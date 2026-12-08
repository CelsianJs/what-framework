//! Semantic pre-pass & sound bailout analysis over OXC `Program<'a>` + `Semantic<'a>`.

use oxc_ast::ast::*;
use oxc_semantic::Semantic;
use oxc_span::{GetSpan, Span};
use oxc_syntax::symbol::SymbolId;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::markup::*;
use crate::state::{CompilerState, ExistingImportInfo};
use crate::tables::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ControlFlowKind {
    Show,
    For,
    Switch,
    Match,
}

#[derive(Debug, Clone)]
pub struct DestructuredPropsInfo {
    /// Span of the parameter `ObjectPattern` to replace with `_props` (or hygienic name).
    pub pattern_span: Span,
    pub param_name: String,
}

#[derive(Debug, Clone)]
pub struct PropAliasInfo {
    pub props_name: String,
    pub chain: Vec<String>,
}

pub struct AnalysisResult {
    pub has_jsx: bool,
    pub imported_symbols: FxHashSet<SymbolId>,
    pub imported_names: FxHashSet<String>,
    pub what_imports: FxHashSet<String>,
    pub foreign_imports: FxHashSet<String>,
    pub control_flow_aliases: FxHashMap<String, ControlFlowKind>,
    pub signal_symbols: FxHashSet<SymbolId>,
    pub signal_names: FxHashSet<String>,
    /// `SymbolId` of local `const x = useCustomHook(...)` bindings (`markHookResults`).
    pub hook_result_symbols: FxHashSet<SymbolId>,
    pub plain_fn_components: FxHashSet<SymbolId>,
    pub static_const_symbols: FxHashSet<SymbolId>,
    /// `SymbolId` of plain `(props)` component parameter.
    pub props_param_symbols: FxHashSet<SymbolId>,
    /// `SymbolId` of destructured `({ a, b })` local bindings -> `(props_param_name, key)`.
    pub destructured_prop_bindings: FxHashMap<SymbolId, (String, String)>,
    /// Parameter pattern rewrites for simple flat destructured component props.
    pub destructured_params: Vec<DestructuredPropsInfo>,
    /// Inlined `const id = props.params.id;` aliases (`inlinePropAliases`).
    pub prop_alias_bindings: FxHashMap<SymbolId, PropAliasInfo>,
    /// Statement byte spans `(start, end)` to remove for inlined prop alias declarations.
    pub prop_alias_removals: Vec<(u32, u32)>,
    /// Byte spans `(start, end)` of `props.a.b` / `destructured.b` reads in component run
    /// (DOM mode only) to rewrite to `_$propField(props, "a", "b")` (`markPropFieldReads`).
    pub prop_field_rewrites: FxHashMap<(u32, u32), (String, String, String)>,
    /// Byte spans `(start, end)` of inlined prop alias identifier reads in component run
    /// (DOM mode only, chain.len() >= 2) to emit `_$propField(...)` (+ optional tail).
    pub prop_alias_field_spans: FxHashSet<(u32, u32)>,
    /// Start offsets of `JSXElement` nodes that are direct keyed `.map()` row roots.
    pub row_key_elements: FxHashSet<u32>,
    /// Byte spans of all JSX roots/elements so O(1) range check tells whether an expr holds JSX.
    pub jsx_spans: Vec<(u32, u32)>,
    /// Byte spans of `<noscript>` children ranges to empty on client DOM target.
    pub noscript_spans: Vec<u32>,
}

impl AnalysisResult {
    pub fn has_prop_field_in_span(&self, span: Span) -> bool {
        if self.prop_field_rewrites.is_empty() && self.prop_alias_field_spans.is_empty() {
            return false;
        }
        self.prop_field_rewrites
            .keys()
            .any(|&(s, e)| s >= span.start && e <= span.end)
            || self
                .prop_alias_field_spans
                .iter()
                .any(|&(s, e)| s >= span.start && e <= span.end)
    }

    pub fn span_has_jsx(&self, span: Span) -> bool {
        // Binary search on sorted jsx_spans
        let idx = self.jsx_spans.partition_point(|&(s, _)| s < span.start);
        for &(s, e) in &self.jsx_spans[idx..] {
            if s >= span.end {
                break;
            }
            if e <= span.end {
                return true;
            }
        }
        false
    }

    pub fn control_flow_kind(&self, tag: &str) -> Option<ControlFlowKind> {
        if let Some(&k) = self.control_flow_aliases.get(tag) {
            return Some(k);
        }
        if self.foreign_imports.contains(tag) {
            return None;
        }
        match tag {
            "Show" => Some(ControlFlowKind::Show),
            "For" => Some(ControlFlowKind::For),
            "Switch" => Some(ControlFlowKind::Switch),
            "Match" => Some(ControlFlowKind::Match),
            _ => None,
        }
    }
}

pub fn analyze_program<'a>(
    program: &'a Program<'a>,
    semantic: &'a Semantic<'a>,
    source: &str,
    state: &mut CompilerState,
) -> Result<AnalysisResult, &'static str> {
    let scoping = semantic.scoping();

    let mut res = AnalysisResult {
        has_jsx: false,
        imported_symbols: FxHashSet::default(),
        imported_names: FxHashSet::default(),
        what_imports: FxHashSet::default(),
        foreign_imports: FxHashSet::default(),
        control_flow_aliases: FxHashMap::default(),
        signal_symbols: FxHashSet::default(),
        signal_names: FxHashSet::default(),
        hook_result_symbols: FxHashSet::default(),
        plain_fn_components: FxHashSet::default(),
        static_const_symbols: FxHashSet::default(),
        props_param_symbols: FxHashSet::default(),
        destructured_prop_bindings: FxHashMap::default(),
        destructured_params: Vec::new(),
        prop_alias_bindings: FxHashMap::default(),
        prop_alias_removals: Vec::new(),
        prop_field_rewrites: FxHashMap::default(),
        prop_alias_field_spans: FxHashSet::default(),
        row_key_elements: FxHashSet::default(),
        jsx_spans: Vec::new(),
        noscript_spans: Vec::new(),
    };

    // 1. Scan top-level imports & check bailout import sources
    let mut signal_creator_locals: FxHashSet<String> = FxHashSet::default();
    let mut what_imported_names: FxHashMap<SymbolId, String> = FxHashMap::default();
    let mut what_router_imported_names: FxHashMap<SymbolId, String> = FxHashMap::default();
    let mut use_effect_symbols: FxHashSet<SymbolId> = FxHashSet::default();
    let mut use_context_symbols: FxHashSet<SymbolId> = FxHashSet::default();
    let mut h_locals: FxHashSet<String> = FxHashSet::default();
    let mut imports_create_store = false;

    for stmt in &program.body {
        if let Statement::ImportDeclaration(decl) = stmt {
            if decl.import_kind.is_type() {
                continue;
            }
            let Some(src) = decl.source.value.as_str() else {
                return Err("lone_surrogate");
            };
            if src == "what-react/translated" {
                return Err("what_react_translated");
            }
            if is_server_action_source(src) {
                return Err("server_action_source");
            }
            let is_what = is_what_module_source(src);
            let is_reactive_src = is_what || src.starts_with("./") || src.starts_with("../");

            // Track existing render/ssr/core imports for merging
            if !state.ssr
                && (src == "what-framework/render" || src == "what-core/render")
                && state.existing_render_import.is_none()
            {
                state.existing_render_import = Some(extract_existing_import(decl, source));
            }
            if state.ssr
                && src == "what-framework/ssr-runtime"
                && state.existing_ssr_import.is_none()
            {
                state.existing_ssr_import = Some(extract_existing_import(decl, source));
            }
            if (src == "what-framework" || src == "what-core")
                && state.existing_core_import.is_none()
            {
                state.existing_core_import = Some(extract_existing_import(decl, source));
            }

            if let Some(specs) = &decl.specifiers {
                for spec in specs {
                    let (local_id, imported_name): (&BindingIdentifier<'a>, Option<&str>) =
                        match spec {
                            ImportDeclarationSpecifier::ImportSpecifier(s) => {
                                let imp = match &s.imported {
                                    ModuleExportName::IdentifierName(id) => Some(id.name.as_str()),
                                    ModuleExportName::IdentifierReference(id) => {
                                        Some(id.name.as_str())
                                    }
                                    ModuleExportName::StringLiteral(sl) => sl.value.as_str(),
                                };
                                (&s.local, imp)
                            }
                            ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => {
                                (&s.local, None)
                            }
                            ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => {
                                (&s.local, None)
                            }
                        };
                    let local_name = local_id.name.as_str();
                    state.record_name(local_name);
                    let sym = local_id.symbol_id.get();

                    if is_reactive_src || is_hook_or_creator_name(local_name) {
                        res.imported_names.insert(local_name.to_string());
                        if let Some(sid) = sym {
                            res.imported_symbols.insert(sid);
                        }
                    }
                    if is_what || src == "what-router" || src.starts_with("what-router/") {
                        if let Some(sid) = sym {
                            if let Some(orig) = imported_name {
                                if src == "what-router" || src.starts_with("what-router/") {
                                    what_router_imported_names.insert(sid, orig.to_string());
                                }
                                if is_core_component(orig)
                                    || matches!(
                                        orig,
                                        "Router"
                                            | "FileRouter"
                                            | "Link"
                                            | "NavLink"
                                            | "Outlet"
                                            | "Redirect"
                                    )
                                {
                                    res.plain_fn_components.insert(sid);
                                }
                            }
                        }
                    }
                    if is_what {
                        res.what_imports.insert(local_name.to_string());
                        if let Some(orig) = imported_name {
                            if let Some(sid) = sym {
                                what_imported_names.insert(sid, orig.to_string());
                                if orig == "useEffect" {
                                    use_effect_symbols.insert(sid);
                                }
                                if orig == "useContext" {
                                    use_context_symbols.insert(sid);
                                }
                            }
                            if orig == "createStore" {
                                imports_create_store = true;
                            }
                            if is_signal_creator(orig) {
                                signal_creator_locals.insert(local_name.to_string());
                            }
                            if orig == "h" {
                                h_locals.insert(local_name.to_string());
                            }
                            match orig {
                                "Show" => {
                                    res.control_flow_aliases
                                        .insert(local_name.to_string(), ControlFlowKind::Show);
                                }
                                "For" => {
                                    res.control_flow_aliases
                                        .insert(local_name.to_string(), ControlFlowKind::For);
                                }
                                "Switch" => {
                                    res.control_flow_aliases
                                        .insert(local_name.to_string(), ControlFlowKind::Switch);
                                }
                                "Match" => {
                                    res.control_flow_aliases
                                        .insert(local_name.to_string(), ControlFlowKind::Match);
                                }
                                _ => {}
                            }
                        }
                    } else if !src.starts_with('.') {
                        res.foreign_imports.insert(local_name.to_string());
                    }
                }
            }
        }
    }

    // 2. Collect all symbol names, JSX spans, signal bindings, static consts, plain fn components,
    //    and check all bailout invariants.
    let mut ctx = ScanCtx {
        semantic,
        scoping,
        state,
        res: &mut res,
        signal_creator_locals: &signal_creator_locals,
        what_imported_names: &what_imported_names,
        what_router_imported_names: &what_router_imported_names,
        use_effect_symbols: &use_effect_symbols,
        use_context_symbols: &use_context_symbols,
        h_locals: &h_locals,
        imports_create_store,
        constant_string_tags: FxHashMap::default(),
    };

    // Pass 2a: Top-level declarations (plain fn components, static consts, signal decls, constant tags)
    for stmt in &program.body {
        ctx.prescan_top_level(stmt)?;
    }

    // Pass 2b: Full program walk (names, JSX spans, nesting, component props/returns/state/cleanup bailouts)
    for stmt in &program.body {
        ctx.scan_stmt(stmt, false)?;
    }

    res.jsx_spans.sort_by_key(|&(s, _)| s);
    Ok(res)
}

fn extract_existing_import<'a>(decl: &'a ImportDeclaration<'a>, source: &str) -> ExistingImportInfo {
    let mut existing_locals = FxHashSet::default();
    let mut has_named = false;
    if let Some(specs) = &decl.specifiers {
        for s in specs {
            match s {
                ImportDeclarationSpecifier::ImportSpecifier(is) => {
                    has_named = true;
                    existing_locals.insert(is.local.name.as_str().to_string());
                }
                ImportDeclarationSpecifier::ImportDefaultSpecifier(d) => {
                    existing_locals.insert(d.local.name.as_str().to_string());
                }
                ImportDeclarationSpecifier::ImportNamespaceSpecifier(n) => {
                    existing_locals.insert(n.local.name.as_str().to_string());
                }
            }
        }
    }
    // Find `}` before `from` if named import exists
    let slice = &source[decl.span.start as usize..decl.span.end as usize];
    let insert_pos = if has_named {
        slice.find('}').map(|rel| decl.span.start + rel as u32)
    } else {
        None
    };
    ExistingImportInfo {
        insert_pos,
        has_named,
        existing_locals,
    }
}

fn is_hook_or_creator_name(name: &str) -> bool {
    if let Some(rest) = name.strip_prefix("use") {
        rest.chars().next().is_some_and(|c| c.is_ascii_uppercase())
    } else if let Some(rest) = name.strip_prefix("create") {
        rest.chars().next().is_some_and(|c| c.is_ascii_uppercase())
    } else {
        false
    }
}

struct ScanCtx<'a, 'b> {
    semantic: &'a Semantic<'a>,
    scoping: &'a oxc_semantic::Scoping,
    state: &'b mut CompilerState,
    res: &'b mut AnalysisResult,
    signal_creator_locals: &'b FxHashSet<String>,
    what_imported_names: &'b FxHashMap<SymbolId, String>,
    what_router_imported_names: &'b FxHashMap<SymbolId, String>,
    use_effect_symbols: &'b FxHashSet<SymbolId>,
    use_context_symbols: &'b FxHashSet<SymbolId>,
    h_locals: &'b FxHashSet<String>,
    imports_create_store: bool,
    constant_string_tags: FxHashMap<SymbolId, String>,
}

impl<'a, 'b> ScanCtx<'a, 'b> {
    fn is_signal_creator_callee(&self, expr: &Expression<'a>) -> bool {
        match expr {
            Expression::Identifier(id) => {
                let name = id.name.as_str();
                is_signal_creator(name) || self.signal_creator_locals.contains(name)
            }
            _ => false,
        }
    }

    fn is_static_pure_literal(&self, expr: &Expression<'a>) -> bool {
        match expr {
            Expression::StringLiteral(_)
            | Expression::NumericLiteral(_)
            | Expression::BooleanLiteral(_)
            | Expression::NullLiteral(_)
            | Expression::BigIntLiteral(_) => true,
            Expression::UnaryExpression(u) => self.is_static_pure_literal(&u.argument),
            Expression::ArrayExpression(arr) => arr.elements.iter().all(|el| {
                el.as_expression()
                    .is_some_and(|e| self.is_static_pure_literal(e))
            }),
            Expression::ObjectExpression(obj) => obj.properties.iter().all(|p| match p {
                ObjectPropertyKind::ObjectProperty(prop) => {
                    !prop.key.is_expression() && self.is_static_pure_literal(&prop.value)
                }
                ObjectPropertyKind::MethodProperty(_) | ObjectPropertyKind::SpreadProperty(_) => {
                    false
                }
            }),
            Expression::TemplateLiteral(t) => t.expressions.is_empty(),
            _ => false,
        }
    }

    fn prescan_top_level(&mut self, stmt: &'a Statement<'a>) -> Result<(), &'static str> {
        match stmt {
            Statement::FunctionDeclaration(f) => {
                if let Some(id) = &f.id {
                    self.state.record_name(id.name.as_str());
                    if let Some(sid) = id.symbol_id.get() {
                        if !f.r#async && !f.generator && !self.scoping.symbol_is_mutated(sid) {
                            self.res.plain_fn_components.insert(sid);
                        }
                    }
                }
            }
            Statement::VariableDeclaration(v) => self.prescan_var_decl(v, false),
            Statement::ExportDeclaration(e) => match &e.declaration {
                Declaration::FunctionDeclaration(f) => {
                    if let Some(id) = &f.id {
                        self.state.record_name(id.name.as_str());
                    }
                }
                Declaration::VariableDeclaration(v) => self.prescan_var_decl(v, true),
                _ => {}
            },
            Statement::ExportDefaultDeclaration(e) => {
                if let ExportDefaultDeclarationKind::FunctionDeclaration(f) = &e.declaration {
                    if let Some(id) = &f.id {
                        self.state.record_name(id.name.as_str());
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn prescan_var_decl(&mut self, v: &'a VariableDeclaration<'a>, exported: bool) {
        for d in &v.declarations {
            if let Some(init) = &d.init {
                // Signal creator binding
                if let Expression::CallExpression(call) = init {
                    if self.is_signal_creator_callee(&call.callee) {
                        self.record_signal_binding(&d.id);
                    }
                }
                if let BindingPattern::BindingIdentifier(id) = &d.id {
                    self.state.record_name(id.name.as_str());
                    if let Some(sid) = id.symbol_id.get() {
                        if v.kind == VariableDeclarationKind::Const
                            && !self.scoping.symbol_is_mutated(sid)
                        {
                            // Plain function component const
                            match init {
                                Expression::ArrowFunctionExpression(a) if !a.r#async => {
                                    self.res.plain_fn_components.insert(sid);
                                }
                                Expression::FunctionExpression(f)
                                    if !exported && !f.r#async && !f.generator =>
                                {
                                    self.res.plain_fn_components.insert(sid);
                                }
                                Expression::StringLiteral(s) => {
                                    if let Some(val) = s.value.as_str() {
                                        if id.name.as_str().chars().next().is_some_and(|c| c.is_ascii_uppercase())
                                            && is_lowercase_html_tag(val)
                                        {
                                            self.constant_string_tags.insert(sid, val.to_string());
                                        }
                                    }
                                    self.res.static_const_symbols.insert(sid);
                                }
                                _ => {
                                    if self.is_static_pure_literal(init) {
                                        self.res.static_const_symbols.insert(sid);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    fn record_signal_binding(&mut self, pat: &'a BindingPattern<'a>) {
        match pat {
            BindingPattern::BindingIdentifier(id) => {
                self.res.signal_names.insert(id.name.as_str().to_string());
                if let Some(sid) = id.symbol_id.get() {
                    self.res.signal_symbols.insert(sid);
                }
            }
            BindingPattern::ArrayPattern(arr) => {
                for el in &arr.elements {
                    if let Some(bp) = el.as_binding_pattern() {
                        self.record_signal_binding(bp);
                    }
                }
            }
            BindingPattern::ObjectPattern(obj) => {
                for p in &obj.properties {
                    self.record_signal_binding(&p.value);
                }
            }
            BindingPattern::AssignmentPattern(ap) => self.record_signal_binding(&ap.left),
        }
    }

    fn scan_stmt(&mut self, stmt: &'a Statement<'a>, in_component: bool) -> Result<(), &'static str> {
        match stmt {
            Statement::FunctionDeclaration(f) => self.scan_function(f)?,
            Statement::ExportDeclaration(e) => match &e.declaration {
                Declaration::FunctionDeclaration(f) => self.scan_function(f)?,
                Declaration::VariableDeclaration(v) => self.scan_var_decl(v, in_component)?,
                Declaration::ClassDeclaration(c) => self.scan_class(c)?,
                _ => {}
            },
            Statement::ExportDefaultDeclaration(e) => match &e.declaration {
                ExportDefaultDeclarationKind::FunctionDeclaration(f) => self.scan_function(f)?,
                ExportDefaultDeclarationKind::ClassDeclaration(c) => self.scan_class(c)?,
                other => {
                    if let Some(expr) = other.as_expression() {
                        self.scan_expr(expr, in_component)?;
                    }
                }
            },
            Statement::VariableDeclaration(v) => self.scan_var_decl(v, in_component)?,
            Statement::ClassDeclaration(c) => self.scan_class(c)?,
            Statement::BlockStatement(b) => {
                for s in &b.body {
                    self.scan_stmt(s, in_component)?;
                }
            }
            Statement::ExpressionStatement(e) => self.scan_expr(&e.expression, in_component)?,
            Statement::ReturnStatement(r) => {
                if let Some(arg) = &r.argument {
                    self.scan_expr(arg, in_component)?;
                }
            }
            Statement::IfStatement(i) => {
                self.scan_expr(&i.test, in_component)?;
                self.scan_stmt(&i.consequent, in_component)?;
                if let Some(alt) = &i.alternate {
                    self.scan_stmt(alt, in_component)?;
                }
            }
            Statement::SwitchStatement(sw) => {
                self.scan_expr(&sw.discriminant, in_component)?;
                for c in &sw.cases {
                    if let Some(t) = &c.test {
                        self.scan_expr(t, in_component)?;
                    }
                    for s in &c.consequent {
                        self.scan_stmt(s, in_component)?;
                    }
                }
            }
            Statement::ForStatement(f) => {
                if let Some(init) = &f.init {
                    match init {
                        ForStatementInit::VariableDeclaration(v) => {
                            self.scan_var_decl(v, in_component)?;
                        }
                        _ => {
                            if let Some(e) = init.as_expression() {
                                self.scan_expr(e, in_component)?;
                            }
                        }
                    }
                }
                if let Some(t) = &f.test {
                    self.scan_expr(t, in_component)?;
                }
                if let Some(u) = &f.update {
                    self.scan_expr(u, in_component)?;
                }
                self.scan_stmt(&f.body, in_component)?;
            }
            Statement::ForOfStatement(f) => {
                self.scan_expr(&f.right, in_component)?;
                self.scan_stmt(&f.body, in_component)?;
            }
            Statement::ForInStatement(f) => {
                self.scan_expr(&f.right, in_component)?;
                self.scan_stmt(&f.body, in_component)?;
            }
            Statement::WhileStatement(w) => {
                self.scan_expr(&w.test, in_component)?;
                self.scan_stmt(&w.body, in_component)?;
            }
            Statement::DoWhileStatement(w) => {
                self.scan_stmt(&w.body, in_component)?;
                self.scan_expr(&w.test, in_component)?;
            }
            Statement::TryStatement(tr) => {
                for s in &tr.block.body {
                    self.scan_stmt(s, in_component)?;
                }
                if let Some(h) = &tr.handler {
                    for s in &h.body.body {
                        self.scan_stmt(s, in_component)?;
                    }
                }
                if let Some(fin) = &tr.finalizer {
                    for s in &fin.body {
                        self.scan_stmt(s, in_component)?;
                    }
                }
            }
            Statement::ThrowStatement(t) => self.scan_expr(&t.argument, in_component)?,
            _ => {}
        }
        Ok(())
    }

    fn scan_class(&mut self, c: &'a Class<'a>) -> Result<(), &'static str> {
        if let Some(id) = &c.id {
            self.state.record_name(id.name.as_str());
        }
        for el in &c.body.body {
            if let ClassElement::MethodDefinition(m) = el {
                if let PropertyKey::StaticIdentifier(k) = &m.key {
                    if k.name.as_str() == "render" && body_contains_jsx_opt(m.value.body.as_deref()) {
                        return Err("class_component_render");
                    }
                }
                self.scan_function(&m.value)?;
            } else if let ClassElement::PropertyDefinition(p) = el {
                if let Some(v) = &p.value {
                    self.scan_expr(v, false)?;
                }
            }
        }
        Ok(())
    }

    fn scan_var_decl(
        &mut self,
        v: &'a VariableDeclaration<'a>,
        in_component: bool,
    ) -> Result<(), &'static str> {
        for d in &v.declarations {
            self.record_pattern_names(&d.id);
            if let Some(init) = &d.init {
                let unwrapped = unwrap_expr_ast(init);
                if let Expression::CallExpression(call) = unwrapped {
                    if self.is_signal_creator_callee(&call.callee) {
                        self.record_signal_binding(&d.id);
                    } else if !self.state.framework_file && v.kind == VariableDeclarationKind::Const
                    {
                        self.try_record_hook_result(&d.id, call);
                    }
                }
                if let BindingPattern::BindingIdentifier(id) = &d.id {
                    if let Some(sid) = id.symbol_id.get() {
                        if v.kind == VariableDeclarationKind::Const
                            && !self.scoping.symbol_is_mutated(sid)
                            && self.is_static_pure_literal(init)
                        {
                            self.res.static_const_symbols.insert(sid);
                        }
                    }
                }
                self.scan_expr(init, in_component)?;
            }
        }
        Ok(())
    }

    fn try_record_hook_result(&mut self, pat: &'a BindingPattern<'a>, call: &'a CallExpression<'a>) {
        let BindingPattern::BindingIdentifier(id) = pat else {
            return;
        };
        let Some(sid) = id.symbol_id.get() else {
            return;
        };
        if !self.is_custom_hook_call(call) {
            return;
        }
        self.res.hook_result_symbols.insert(sid);
    }

    fn is_custom_hook_call(&self, call: &'a CallExpression<'a>) -> bool {
        let Expression::Identifier(callee) = &call.callee else {
            return false;
        };
        let cname = callee.name.as_str();
        let Some(rest) = cname.strip_prefix("use") else {
            return false;
        };
        if !rest
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        {
            return false;
        }
        if let Some(ref_id) = callee.reference_id.get() {
            if let Some(csid) = self.scoping.get_reference(ref_id).symbol_id() {
                if let Some(orig) = self.what_imported_names.get(&csid) {
                    if is_unlive_what_hook(orig) || is_signal_creator(orig) {
                        return false;
                    }
                }
                if let Some(orig) = self.what_router_imported_names.get(&csid) {
                    if is_unlive_what_hook(orig) {
                        return false;
                    }
                }
            }
        }
        true
    }

    fn is_what_use_context_call(&self, call: &'a CallExpression<'a>) -> bool {
        let Expression::Identifier(callee) = &call.callee else {
            return false;
        };
        if let Some(ref_id) = callee.reference_id.get() {
            if let Some(csid) = self.scoping.get_reference(ref_id).symbol_id() {
                return self.use_context_symbols.contains(&csid);
            }
        }
        false
    }

    fn is_what_use_effect_call(&self, call: &'a CallExpression<'a>) -> bool {
        let Expression::Identifier(callee) = &call.callee else {
            return false;
        };
        if let Some(ref_id) = callee.reference_id.get() {
            if let Some(csid) = self.scoping.get_reference(ref_id).symbol_id() {
                return self.use_effect_symbols.contains(&csid);
            }
        }
        false
    }

    fn record_pattern_names(&mut self, pat: &'a BindingPattern<'a>) {
        match pat {
            BindingPattern::BindingIdentifier(id) => self.state.record_name(id.name.as_str()),
            BindingPattern::ObjectPattern(obj) => {
                for p in &obj.properties {
                    self.record_pattern_names(&p.value);
                }
                if let Some(rest) = &obj.rest {
                    self.record_pattern_names(&rest.argument);
                }
            }
            BindingPattern::ArrayPattern(arr) => {
                for el in &arr.elements {
                    if let Some(bp) = el.as_binding_pattern() {
                        self.record_pattern_names(bp);
                    }
                }
                if let Some(rest) = &arr.rest {
                    self.record_pattern_names(&rest.argument);
                }
            }
            BindingPattern::AssignmentPattern(ap) => self.record_pattern_names(&ap.left),
        }
    }

    fn scan_function(&mut self, f: &'a Function<'a>) -> Result<(), &'static str> {
        if let Some(id) = &f.id {
            self.state.record_name(id.name.as_str());
        }
        for p in &f.params.items {
            self.record_pattern_names(&p.pattern);
        }
        let Some(body) = &f.body else { return Ok(()); };
        if body
            .directives
            .iter()
            .any(|d| d.directive.as_str() == "what-react")
        {
            return Err("what_react_directive");
        }

        let fn_node_id = f.node_id.get();
        let is_row = self.is_row_function(fn_node_id);
        let is_named = self.is_named_component(fn_node_id, f.id.as_ref());
        let has_jsx_in_body = body_contains_jsx(body);
        let is_component = has_jsx_in_body
            || (!self.state.framework_file && body_calls_h(body, self.h_locals));
        if !has_jsx_in_body && is_component {
            if !f.params.items.is_empty() {
                return Err("non_jsx_component");
            }
        }

        if has_jsx_in_body && !is_row {
            self.check_component_function(
                fn_node_id,
                is_named,
                f.r#async || f.generator,
                &f.params,
                &body.statements,
                None,
            )?;
        }

        for s in &body.statements {
            self.scan_stmt(s, has_jsx_in_body && !is_row)?;
        }
        Ok(())
    }

    fn scan_arrow(&mut self, a: &'a ArrowFunctionExpression<'a>) -> Result<(), &'static str> {
        for p in &a.params.items {
            self.record_pattern_names(&p.pattern);
        }
        let fn_node_id = a.node_id.get();
        let is_row = self.is_row_function(fn_node_id);
        let is_named = self.is_named_component(fn_node_id, None);
        match &a.body {
            ArrowFunctionBody::FunctionBody(fb) => {
                if fb
                    .directives
                    .iter()
                    .any(|d| d.directive.as_str() == "what-react")
                {
                    return Err("what_react_directive");
                }
                let has_jsx_in_body = body_contains_jsx(fb);
                if has_jsx_in_body && !is_row {
                    self.check_component_function(
                        fn_node_id,
                        is_named,
                        a.r#async,
                        &a.params,
                        &fb.statements,
                        None,
                    )?;
                }
                for s in &fb.statements {
                    self.scan_stmt(s, has_jsx_in_body && !is_row)?;
                }
            }
            other => {
                if let Some(expr) = other.as_expression() {
                    let has_jsx_in_body = expr_contains_jsx(expr);
                    if has_jsx_in_body && !is_row {
                        self.check_component_function(
                            fn_node_id,
                            is_named,
                            a.r#async,
                            &a.params,
                            &[],
                            Some(expr),
                        )?;
                    }
                    self.scan_expr(expr, has_jsx_in_body && !is_row)?;
                }
            }
        }
        Ok(())
    }

    /// Exact port of `component-analysis.js:isRowFunction`:
    /// callback passed to a method call (`.map(...)`, `.then(...)`), or inside a JSX attribute
    /// (`fallback={...}`, `onClick={...}`), or direct child of `<For>`.
    fn is_row_function(&self, node_id: oxc_syntax::node::NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let parent = nodes.parent_node(node_id);
        match parent.kind() {
            oxc_ast::AstKind::CallExpression(call) => matches!(
                &call.callee,
                Expression::StaticMemberExpression(_)
                    | Expression::ComputedMemberExpression(_)
                    | Expression::ChainExpression(_)
            ),
            oxc_ast::AstKind::JSXExpressionContainer(_) => {
                let gp = nodes.parent_node(parent.id());
                match gp.kind() {
                    oxc_ast::AstKind::JSXAttribute(_) => true,
                    oxc_ast::AstKind::JSXElement(el) => jsx_element_name_str(&el.opening_element.name)
                        .is_some_and(|n| self.res.control_flow_kind(&n) == Some(ControlFlowKind::For)),
                    _ => false,
                }
            }
            _ => false,
        }
    }

    /// Exact port of `live-props.js:isComponentFunction`: componentName starts with `[A-Z]`.
    fn is_named_component(
        &self,
        node_id: oxc_syntax::node::NodeId,
        fn_id: Option<&BindingIdentifier<'a>>,
    ) -> bool {
        if let Some(id) = fn_id {
            return id
                .name
                .as_str()
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_uppercase);
        }
        let nodes = self.semantic.nodes();
        let mut cur = nodes.parent_node(node_id);
        while matches!(cur.kind(), oxc_ast::AstKind::CallExpression(_)) {
            cur = nodes.parent_node(cur.id());
        }
        if let oxc_ast::AstKind::VariableDeclarator(decl) = cur.kind() {
            if let BindingPattern::BindingIdentifier(id) = &decl.id {
                return id
                    .name
                    .as_str()
                    .as_bytes()
                    .first()
                    .is_some_and(u8::is_ascii_uppercase);
            }
        }
        false
    }

    /// Finds the nearest enclosing function/arrow `NodeId` of `node_id`.
    fn enclosing_function_node(&self, mut node_id: oxc_syntax::node::NodeId) -> Option<oxc_syntax::node::NodeId> {
        let nodes = self.semantic.nodes();
        loop {
            let parent = nodes.parent_node(node_id);
            if parent.id() == node_id {
                return None;
            }
            match parent.kind() {
                oxc_ast::AstKind::Function(_) | oxc_ast::AstKind::ArrowFunctionExpression(_) => {
                    return Some(parent.id());
                }
                oxc_ast::AstKind::Program(_) => return None,
                _ => node_id = parent.id(),
            }
        }
    }

    fn check_component_function(
        &mut self,
        fn_node_id: oxc_syntax::node::NodeId,
        is_named: bool,
        is_async_or_gen: bool,
        params: &'a FormalParameters<'a>,
        stmts: &'a [Statement<'a>],
        arrow_expr_body: Option<&'a Expression<'a>>,
    ) -> Result<(), &'static str> {
        let mut comp_signals: FxHashSet<SymbolId> = FxHashSet::default();
        let mut comp_hook_results: FxHashSet<SymbolId> = FxHashSet::default();
        let mut comp_hook_parts: FxHashSet<SymbolId> = FxHashSet::default();
        let mut comp_context_syms: FxHashSet<SymbolId> = FxHashSet::default();
        let mut comp_prop_syms: FxHashSet<SymbolId> = FxHashSet::default();
        let mut comp_live_prop_syms: FxHashSet<SymbolId> = FxHashSet::default();
        let mut comp_props_param: Option<(SymbolId, String)> = None;

        // 0. Pre-scan direct body statements for signals, custom hooks, useContext, and live lets.
        for stmt in stmts {
            if let Statement::VariableDeclaration(v) = stmt {
                for d in &v.declarations {
                    if let Some(init) = &d.init {
                        let unwrapped = unwrap_expr_ast(init);
                        if let Expression::CallExpression(call) = unwrapped {
                            if self.is_signal_creator_callee(&call.callee) {
                                self.record_signal_binding(&d.id);
                                collect_first_signal_sym(&d.id, &mut comp_signals);
                            } else if !self.state.framework_file
                                && v.kind == VariableDeclarationKind::Const
                            {
                                if self.is_what_use_context_call(call) {
                                    collect_pattern_syms(&d.id, &mut comp_context_syms);
                                } else if self.is_custom_hook_call(call) {
                                    match &d.id {
                                        BindingPattern::BindingIdentifier(id) => {
                                            if let Some(sid) = id.symbol_id.get() {
                                                self.res.hook_result_symbols.insert(sid);
                                                comp_hook_results.insert(sid);
                                            }
                                        }
                                        _ => {
                                            collect_pattern_syms(&d.id, &mut comp_hook_parts);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    // Exact `memoLiveLets` check: only bail if a `let` in a named component body
                    // has a direct write at the component's own function level (NOT inside nested
                    // callbacks like `onCleanup(() => { gone = true })` or `ref={el => { box = el }}`).
                    if is_named
                        && !is_async_or_gen
                        && !self.state.framework_file
                        && v.kind == VariableDeclarationKind::Let
                    {
                        if let BindingPattern::BindingIdentifier(id) = &d.id {
                            if let Some(sid) = id.symbol_id.get() {
                                if self.scoping.symbol_is_mutated(sid) {
                                    let has_body_write = self
                                        .scoping
                                        .get_resolved_reference_ids(sid)
                                        .iter()
                                        .any(|rid| {
                                            let r = self.scoping.get_reference(*rid);
                                            r.is_write()
                                                && self.enclosing_function_node(r.node_id())
                                                    == Some(fn_node_id)
                                        });
                                    if has_body_write {
                                        return Err("live_let_in_component");
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // 1. Check props parameter (`deferPlacedProps` applies when 1 param, or 2nd param is ident ref)
        let valid_props_arity = params.items.len() == 1
            || (params.items.len() == 2
                && matches!(params.items[1].pattern, BindingPattern::BindingIdentifier(_)));
        if valid_props_arity {
            if let Some(first_param) = params.items.first() {
                match &first_param.pattern {
                    BindingPattern::BindingIdentifier(id) => {
                        if let Some(sid) = id.symbol_id.get() {
                            if self.scoping.symbol_is_mutated(sid) {
                                return Err("mutated_props_param");
                            }
                            self.res.props_param_symbols.insert(sid);
                            comp_props_param = Some((sid, id.name.as_str().to_string()));
                            self.process_ident_props_param(
                                sid,
                                id.name.as_str(),
                                fn_node_id,
                                stmts,
                                &mut comp_live_prop_syms,
                            )?;
                        }
                    }
                    BindingPattern::ObjectPattern(obj) => {
                        if obj.rest.is_some() {
                            return Err("props_rest_pattern");
                        }
                        let mut prop_keys = FxHashMap::default();
                        for prop in &obj.properties {
                            if prop.key.is_expression() {
                                return Err("props_computed_pattern");
                            }
                            let key_name = match &prop.key {
                                PropertyKey::StaticIdentifier(k) => k.name.as_str().to_string(),
                                PropertyKey::StaticStringLiteral(s) => {
                                    s.value.as_str().ok_or("lone_surrogate")?.to_string()
                                }
                                _ => return Err("props_complex_key"),
                            };
                            match &prop.value {
                                BindingPattern::BindingIdentifier(local) => {
                                    let Some(sid) = local.symbol_id.get() else {
                                        return Err("props_missing_sym");
                                    };
                                    if self.scoping.symbol_is_mutated(sid) {
                                        return Err("mutated_destructured_prop");
                                    }
                                    prop_keys.insert(sid, key_name);
                                }
                                _ => return Err("props_nested_or_default_pattern"),
                            }
                        }
                        let param_name = self.state.unique_name("_props$");
                        for (&sid, key) in &prop_keys {
                            comp_prop_syms.insert(sid);
                            if !is_unreported_prop(key) {
                                comp_live_prop_syms.insert(sid);
                            }
                            self.res
                                .destructured_prop_bindings
                                .insert(sid, (param_name.clone(), key.clone()));
                        }
                        if !self.state.ssr {
                            for (&sid, key) in &prop_keys {
                                if key != "children" {
                                    self.mark_destructured_prop_field_reads(
                                        sid,
                                        &param_name,
                                        key,
                                        fn_node_id,
                                    )?;
                                }
                            }
                        }
                        self.res.destructured_params.push(DestructuredPropsInfo {
                            pattern_span: obj.span,
                            param_name,
                        });
                    }
                    _ => return Err("props_non_ident_pattern"),
                }
            }
        }

        // 2. Check `lowerLiveReturns` & `memoBranchValues` (named non-async component only)
        if !self.state.framework_file && is_named && !is_async_or_gen {
            // Collect local `const`s whose initializer reads a live value or `useContext`
            let mut derived_live_consts: FxHashSet<SymbolId> = FxHashSet::default();
            for s in stmts {
                if let Statement::VariableDeclaration(v) = s {
                    if v.kind != VariableDeclarationKind::Const {
                        continue;
                    }
                    for d in &v.declarations {
                        let Some(init) = &d.init else { continue; };
                        if matches!(
                            unwrap_expr_ast(init),
                            Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)
                        ) {
                            continue;
                        }
                        if self.expr_reads_live_return_val(
                            init,
                            comp_props_param.as_ref().map(|(s, _)| *s),
                            &comp_live_prop_syms,
                            &comp_signals,
                            &comp_hook_results,
                            &comp_hook_parts,
                            &comp_context_syms,
                            &derived_live_consts,
                        ) {
                            collect_pattern_syms(&d.id, &mut derived_live_consts);
                        }
                    }
                }
            }

            // Expression arrow returning conditional/logical (`const Foo = (p) => p.ok ? <A/> : <B/>`)
            if let Some(expr) = arrow_expr_body {
                let inner = unwrap_expr_ast(expr);
                let test_opt = match inner {
                    Expression::ConditionalExpression(c) => Some(&c.test),
                    Expression::LogicalExpression(l) => Some(&l.left),
                    _ => None,
                };
                if let Some(test) = test_opt {
                    if self.expr_reads_live_return_val(
                        test,
                        comp_props_param.as_ref().map(|(s, _)| *s),
                        &comp_live_prop_syms,
                        &comp_signals,
                        &comp_hook_results,
                        &comp_hook_parts,
                        &comp_context_syms,
                        &derived_live_consts,
                    ) {
                        return Err("live_return_arrow_branch");
                    }
                }
            }

            // Block body: collect branch tests of statements holding `return`
            let mut tests: Vec<&'a Expression<'a>> = Vec::new();
            for s in stmts {
                if stmt_holds_return(s) {
                    collect_branch_tests(s, &mut tests);
                }
            }
            for test in tests {
                if self.expr_reads_live_return_val(
                    test,
                    comp_props_param.as_ref().map(|(s, _)| *s),
                    &comp_live_prop_syms,
                    &comp_signals,
                    &comp_hook_results,
                    &comp_hook_parts,
                    &comp_context_syms,
                    &derived_live_consts,
                ) {
                    return Err("live_return_branch");
                }
            }
        }

        // Check returned helper call with object literal (`liveHelperArgs`)
        for s in stmts {
            if let Statement::ReturnStatement(r) = s {
                if let Some(Expression::CallExpression(c)) = r.argument.as_ref() {
                    if c.arguments
                        .iter()
                        .any(|a| matches!(a, Argument::ObjectExpression(_)))
                    {
                        return Err("live_helper_args");
                    }
                }
            }
        }

        // 3. Check `keepCleanupValues` (only What `useEffect` in named DOM components whose
        //    returned cleanup actually reads a component prop or state accessor!)
        if !self.state.ssr && !self.state.framework_file && is_named && !is_async_or_gen {
            for s in stmts {
                if let Statement::ExpressionStatement(es) = s {
                    if let Expression::CallExpression(call) = &es.expression {
                        if self.is_what_use_effect_call(call) {
                            if let Some(first) = call.arguments.first().and_then(|a| a.as_expression())
                            {
                                self.check_use_effect_cleanup(
                                    first,
                                    comp_props_param.as_ref().map(|(s, _)| *s),
                                    &comp_prop_syms,
                                    &comp_signals,
                                )?;
                            }
                        }
                    }
                }
            }
        }

        // 4. Dev-mode diagnostic parity (`warnDerivedPropOnce` / `warnStoreHookRead`)
        if !self.state.production && !self.state.ssr && !self.state.framework_file && is_named {
            if self.imports_create_store {
                return Err("create_store_dev_warn");
            }
            // If any non-inlined body `const` computes from a live prop and is referenced in JSX,
            // bail in dev mode so Babel emits `ERR_PROP_READ_ONCE` (and `_readOnce` records).
            for s in stmts {
                if let Statement::VariableDeclaration(v) = s {
                    if v.kind != VariableDeclarationKind::Const {
                        continue;
                    }
                    if self
                        .res
                        .prop_alias_removals
                        .iter()
                        .any(|&(rs, _)| rs == v.span.start)
                    {
                        continue;
                    }
                    for d in &v.declarations {
                        let Some(init) = &d.init else { continue; };
                        if matches!(
                            unwrap_expr_ast(init),
                            Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)
                        ) {
                            continue;
                        }
                        if self.expr_reads_prop(
                            init,
                            comp_props_param.as_ref().map(|(s, _)| *s),
                            &comp_live_prop_syms,
                        ) {
                            return Err("derived_prop_dev_warn");
                        }
                    }
                }
            }
        }

        Ok(())
    }

    fn process_ident_props_param(
        &mut self,
        props_sid: SymbolId,
        props_name: &str,
        fn_node_id: oxc_syntax::node::NodeId,
        stmts: &'a [Statement<'a>],
        comp_live_prop_syms: &mut FxHashSet<SymbolId>,
    ) -> Result<(), &'static str> {
        // First detect simple `const id = props.a.b` aliases (`inlinePropAliases`)
        let mut inlined_decl_spans: FxHashSet<(u32, u32)> = FxHashSet::default();
        for stmt in stmts {
            let Statement::VariableDeclaration(v) = stmt else {
                continue;
            };
            if v.kind != VariableDeclarationKind::Const || v.declarations.len() != 1 {
                continue;
            }
            let decl = &v.declarations[0];
            let BindingPattern::BindingIdentifier(alias_id) = &decl.id else {
                continue;
            };
            let Some(alias_sid) = alias_id.symbol_id.get() else {
                continue;
            };
            let Some(init) = &decl.init else { continue; };
            let Some(chain) = self.extract_static_props_chain(init, props_sid) else {
                continue;
            };
            if chain.is_empty() || chain[0] == "children" {
                continue;
            }
            if self.scoping.symbol_is_mutated(alias_sid) {
                continue;
            }
            let ref_ids = self.scoping.get_resolved_reference_ids(alias_sid);
            if ref_ids.is_empty() {
                continue;
            }
            let nodes = self.semantic.nodes();
            let mut safe = true;
            for rid in ref_ids {
                let r = self.scoping.get_reference(*rid);
                let parent = nodes.parent_node(r.node_id());
                if matches!(
                    parent.kind(),
                    oxc_ast::AstKind::JSXOpeningElement(_) | oxc_ast::AstKind::JSXClosingElement(_)
                ) {
                    safe = false;
                    break;
                }
                if let oxc_ast::AstKind::ComputedMemberExpression(cm) = parent.kind() {
                    if static_expr_prop_name(&cm.expression).is_none() {
                        safe = false;
                        break;
                    }
                }
                // If another `const y = alias.foo` chains off this alias, bail cleanly
                if matches!(parent.kind(), oxc_ast::AstKind::VariableDeclarator(_)) {
                    safe = false;
                    break;
                }
            }
            if !safe {
                return Err("prop_alias_complex");
            }
            inlined_decl_spans.insert((decl.span.start, decl.span.end));
            self.res
                .prop_alias_removals
                .push((v.span.start, v.span.end));
            if !is_unreported_prop(&chain[0]) {
                comp_live_prop_syms.insert(alias_sid);
            }
            if !self.state.ssr && chain.len() >= 2 {
                for rid in ref_ids {
                    let r = self.scoping.get_reference(*rid);
                    let rnode = r.node_id();
                    if self.is_node_read_only(rnode) && self.in_component_run(rnode, fn_node_id) {
                        if let oxc_ast::AstKind::IdentifierReference(ir) = nodes.kind(rnode) {
                            self.res
                                .prop_alias_field_spans
                                .insert((ir.span.start, ir.span.end));
                        }
                    }
                }
            }
            self.res.prop_alias_bindings.insert(
                alias_sid,
                PropAliasInfo {
                    props_name: props_name.to_string(),
                    chain,
                },
            );
        }

        // Now inspect all references to `props_sid`
        let nodes = self.semantic.nodes();
        for ref_id in self.scoping.get_resolved_reference_ids(props_sid) {
            let reference = self.scoping.get_reference(*ref_id);
            let node_id = reference.node_id();
            // Skip references inside an inlined `const id = props.a.b` declarator
            if let oxc_ast::AstKind::IdentifierReference(ir) = nodes.kind(node_id) {
                if inlined_decl_spans
                    .iter()
                    .any(|&(s, e)| ir.span.start >= s && ir.span.end <= e)
                {
                    continue;
                }
            }
            let parent = nodes.parent_node(node_id);
            match parent.kind() {
                oxc_ast::AstKind::StaticMemberExpression(m) => {
                    let key1 = m.property.name.as_str();
                    if key1 == "children" {
                        continue;
                    }
                    let gp = nodes.parent_node(parent.id());
                    if matches!(gp.kind(), oxc_ast::AstKind::VariableDeclarator(_)) {
                        return Err("prop_alias_or_body_destructure");
                    }
                    let outer_info = match gp.kind() {
                        oxc_ast::AstKind::StaticMemberExpression(outer)
                            if outer.object.span() == m.span =>
                        {
                            Some((outer.span, outer.property.name.as_str().to_string()))
                        }
                        oxc_ast::AstKind::ComputedMemberExpression(outer)
                            if outer.object.span() == m.span =>
                        {
                            static_expr_prop_name(&outer.expression).map(|k2| (outer.span, k2))
                        }
                        _ => None,
                    };
                    if let Some((outer_span, key2)) = outer_info {
                        if !self.state.ssr
                            && self.is_node_read_only(gp.id())
                            && self.in_component_run(gp.id(), fn_node_id)
                        {
                            self.res.prop_field_rewrites.insert(
                                (outer_span.start, outer_span.end),
                                (props_name.to_string(), key1.to_string(), key2),
                            );
                        }
                    }
                }
                oxc_ast::AstKind::ComputedMemberExpression(m) => {
                    let Some(key1) = static_expr_prop_name(&m.expression) else {
                        continue;
                    };
                    if key1 == "children" {
                        continue;
                    }
                    let gp = nodes.parent_node(parent.id());
                    let outer_info = match gp.kind() {
                        oxc_ast::AstKind::StaticMemberExpression(outer)
                            if outer.object.span() == m.span =>
                        {
                            Some((outer.span, outer.property.name.as_str().to_string()))
                        }
                        oxc_ast::AstKind::ComputedMemberExpression(outer)
                            if outer.object.span() == m.span =>
                        {
                            static_expr_prop_name(&outer.expression).map(|k2| (outer.span, k2))
                        }
                        _ => None,
                    };
                    if let Some((outer_span, key2)) = outer_info {
                        if !self.state.ssr
                            && self.is_node_read_only(gp.id())
                            && self.in_component_run(gp.id(), fn_node_id)
                        {
                            self.res.prop_field_rewrites.insert(
                                (outer_span.start, outer_span.end),
                                (props_name.to_string(), key1, key2),
                            );
                        }
                    }
                }
                oxc_ast::AstKind::SpreadElement(_) => {
                    return Err("props_object_spread");
                }
                oxc_ast::AstKind::VariableDeclarator(_) => {
                    return Err("props_body_alias");
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn mark_destructured_prop_field_reads(
        &mut self,
        prop_sid: SymbolId,
        props_param_name: &str,
        key1: &str,
        fn_node_id: oxc_syntax::node::NodeId,
    ) -> Result<(), &'static str> {
        let nodes = self.semantic.nodes();
        for ref_id in self.scoping.get_resolved_reference_ids(prop_sid) {
            let reference = self.scoping.get_reference(*ref_id);
            let node_id = reference.node_id();
            let parent = nodes.parent_node(node_id);
            let outer_info = match parent.kind() {
                oxc_ast::AstKind::StaticMemberExpression(m) => {
                    // Only non-optional `StaticMemberExpression` where `node_id` is `m.object`
                    if m.optional {
                        None
                    } else if let oxc_ast::AstKind::IdentifierReference(ir) = nodes.kind(node_id) {
                        if m.object.span() == ir.span {
                            Some((m.span, m.property.name.as_str().to_string()))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                }
                oxc_ast::AstKind::ComputedMemberExpression(m) => {
                    if m.optional {
                        None
                    } else if let oxc_ast::AstKind::IdentifierReference(ir) = nodes.kind(node_id) {
                        if m.object.span() == ir.span {
                            static_expr_prop_name(&m.expression).map(|k2| (m.span, k2))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                }
                _ => None,
            };
            if let Some((outer_span, key2)) = outer_info {
                if self.is_node_read_only(parent.id())
                    && self.in_component_run(parent.id(), fn_node_id)
                {
                    self.res.prop_field_rewrites.insert(
                        (outer_span.start, outer_span.end),
                        (props_param_name.to_string(), key1.to_string(), key2),
                    );
                }
            }
        }
        Ok(())
    }

    fn extract_static_props_chain(&self, expr: &'a Expression<'a>, props_sid: SymbolId) -> Option<Vec<String>> {
        let mut chain = Vec::new();
        let mut cur = expr;
        loop {
            match cur {
                Expression::StaticMemberExpression(m) => {
                    chain.push(m.property.name.as_str().to_string());
                    cur = &m.object;
                }
                Expression::ComputedMemberExpression(m) => {
                    let k = static_expr_prop_name(&m.expression)?;
                    chain.push(k);
                    cur = &m.object;
                }
                Expression::Identifier(id) => {
                    let rid = id.reference_id.get()?;
                    if self.scoping.get_reference(rid).symbol_id() == Some(props_sid) && !chain.is_empty() {
                        chain.reverse();
                        return Some(chain);
                    }
                    return None;
                }
                _ => return None,
            }
        }
    }

    /// Exact port of `live-props.js:isReadOnly`.
    fn is_node_read_only(&self, node_id: oxc_syntax::node::NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let node_span = nodes.kind(node_id).span();
        let parent = nodes.parent_node(node_id);
        match parent.kind() {
            oxc_ast::AstKind::CallExpression(c) => c.callee.span() != node_span,
            oxc_ast::AstKind::NewExpression(n) => n.callee.span() != node_span,
            oxc_ast::AstKind::TaggedTemplateExpression(t) => t.tag.span() != node_span,
            oxc_ast::AstKind::AssignmentExpression(a) => a.left.span() != node_span,
            oxc_ast::AstKind::ForInStatement(f) => f.left.span() != node_span,
            oxc_ast::AstKind::ForOfStatement(f) => f.left.span() != node_span,
            oxc_ast::AstKind::UpdateExpression(_) => false,
            oxc_ast::AstKind::UnaryExpression(u) => u.operator != UnaryOperator::Delete,
            oxc_ast::AstKind::ArrayAssignmentTarget(_)
            | oxc_ast::AstKind::AssignmentTargetRest(_)
            | oxc_ast::AstKind::ObjectAssignmentTarget(_)
            | oxc_ast::AstKind::AssignmentTargetWithDefault(_) => false,
            _ => true,
        }
    }

    /// Exact port of `live-props.js:inComponentRun`:
    /// outside JSX, or in the value of a prop handed to a Component element (outside any function).
    fn in_component_run(
        &self,
        mut node_id: oxc_syntax::node::NodeId,
        fn_node_id: oxc_syntax::node::NodeId,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let mut in_function = false;
        loop {
            let parent = nodes.parent_node(node_id);
            if parent.id() == node_id || parent.id() == fn_node_id {
                return true;
            }
            match parent.kind() {
                oxc_ast::AstKind::Function(_) | oxc_ast::AstKind::ArrowFunctionExpression(_) => {
                    in_function = true;
                }
                oxc_ast::AstKind::JSXExpressionContainer(_) => {
                    let attr = nodes.parent_node(parent.id());
                    if in_function {
                        return false;
                    }
                    if let oxc_ast::AstKind::JSXAttribute(a) = attr.kind() {
                        let raw = attr_raw_name(&a.name);
                        if raw == "key" || raw == "ref" {
                            return false;
                        }
                        let opening = nodes.parent_node(attr.id());
                        if let oxc_ast::AstKind::JSXOpeningElement(op) = opening.kind() {
                            return match &op.name {
                                JSXElementName::Identifier(id) => !is_lowercase_html_tag(id.name.as_str()),
                                JSXElementName::IdentifierReference(id) => !is_lowercase_html_tag(id.name.as_str()),
                                JSXElementName::MemberExpression(_) => true,
                                _ => false,
                            };
                        }
                    }
                    return false;
                }
                oxc_ast::AstKind::JSXElement(_)
                | oxc_ast::AstKind::JSXFragment(_)
                | oxc_ast::AstKind::JSXSpreadAttribute(_)
                | oxc_ast::AstKind::JSXSpreadChild(_) => return false,
                oxc_ast::AstKind::Program(_) => return false,
                _ => {}
            }
            node_id = parent.id();
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn expr_reads_live_return_val(
        &self,
        expr: &'a Expression<'a>,
        props_sid: Option<SymbolId>,
        live_prop_syms: &FxHashSet<SymbolId>,
        comp_signals: &FxHashSet<SymbolId>,
        hook_results: &FxHashSet<SymbolId>,
        hook_parts: &FxHashSet<SymbolId>,
        context_syms: &FxHashSet<SymbolId>,
        derived_live_consts: &FxHashSet<SymbolId>,
    ) -> bool {
        match expr {
            Expression::ArrowFunctionExpression(_)
            | Expression::FunctionExpression(_)
            | Expression::ClassExpression(_) => false,
            Expression::Identifier(id) => {
                if let Some(rid) = id.reference_id.get() {
                    if let Some(sid) = self.scoping.get_reference(rid).symbol_id() {
                        return live_prop_syms.contains(&sid)
                            || context_syms.contains(&sid)
                            || derived_live_consts.contains(&sid);
                    }
                }
                false
            }
            Expression::StaticMemberExpression(m) => {
                if let Expression::Identifier(obj) = &m.object {
                    if let Some(rid) = obj.reference_id.get() {
                        if let Some(sid) = self.scoping.get_reference(rid).symbol_id() {
                            if Some(sid) == props_sid && !is_unreported_prop(m.property.name.as_str())
                            {
                                return true;
                            }
                            if hook_results.contains(&sid) || context_syms.contains(&sid) {
                                return true;
                            }
                        }
                    }
                }
                self.expr_reads_live_return_val(
                    &m.object,
                    props_sid,
                    live_prop_syms,
                    comp_signals,
                    hook_results,
                    hook_parts,
                    context_syms,
                    derived_live_consts,
                )
            }
            Expression::ComputedMemberExpression(m) => {
                if let Expression::Identifier(obj) = &m.object {
                    if let Some(rid) = obj.reference_id.get() {
                        if let Some(sid) = self.scoping.get_reference(rid).symbol_id() {
                            if Some(sid) == props_sid {
                                if static_expr_prop_name(&m.expression)
                                    .is_none_or(|k| !is_unreported_prop(&k))
                                {
                                    return true;
                                }
                            }
                            if hook_results.contains(&sid) || context_syms.contains(&sid) {
                                return true;
                            }
                        }
                    }
                }
                self.expr_reads_live_return_val(
                    &m.object,
                    props_sid,
                    live_prop_syms,
                    comp_signals,
                    hook_results,
                    hook_parts,
                    context_syms,
                    derived_live_consts,
                ) || self.expr_reads_live_return_val(
                    &m.expression,
                    props_sid,
                    live_prop_syms,
                    comp_signals,
                    hook_results,
                    hook_parts,
                    context_syms,
                    derived_live_consts,
                )
            }
            Expression::CallExpression(call) => {
                if self.is_what_use_context_call(call) {
                    return true;
                }
                match &call.callee {
                    Expression::Identifier(id) => {
                        if let Some(rid) = id.reference_id.get() {
                            if let Some(sid) = self.scoping.get_reference(rid).symbol_id() {
                                if call.arguments.is_empty() {
                                    if comp_signals.contains(&sid)
                                        || hook_results.contains(&sid)
                                        || hook_parts.contains(&sid)
                                        || self.res.signal_symbols.contains(&sid)
                                        || (self.scoping.symbol_flags(sid).is_import()
                                            && !self.what_imported_names.contains_key(&sid))
                                    {
                                        return true;
                                    }
                                }
                            }
                        }
                    }
                    Expression::StaticMemberExpression(m) => {
                        if let Expression::Identifier(obj) = &m.object {
                            if let Some(rid) = obj.reference_id.get() {
                                if let Some(sid) = self.scoping.get_reference(rid).symbol_id() {
                                    if hook_results.contains(&sid)
                                        || context_syms.contains(&sid)
                                        || (self.scoping.symbol_flags(sid).is_import()
                                            && !self.what_imported_names.contains_key(&sid))
                                    {
                                        return true;
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                }
                self.expr_reads_live_return_val(
                    &call.callee,
                    props_sid,
                    live_prop_syms,
                    comp_signals,
                    hook_results,
                    hook_parts,
                    context_syms,
                    derived_live_consts,
                ) || call.arguments.iter().any(|a| {
                    a.as_expression().is_some_and(|e| {
                        self.expr_reads_live_return_val(
                            e,
                            props_sid,
                            live_prop_syms,
                            comp_signals,
                            hook_results,
                            hook_parts,
                            context_syms,
                            derived_live_consts,
                        )
                    })
                })
            }
            Expression::ChainExpression(c) => match &c.expression {
                ChainElement::CallExpression(call) => self.expr_reads_live_return_val(
                    &call.callee,
                    props_sid,
                    live_prop_syms,
                    comp_signals,
                    hook_results,
                    hook_parts,
                    context_syms,
                    derived_live_consts,
                ) || call.arguments.iter().any(|a| {
                    a.as_expression().is_some_and(|e| {
                        self.expr_reads_live_return_val(
                            e,
                            props_sid,
                            live_prop_syms,
                            comp_signals,
                            hook_results,
                            hook_parts,
                            context_syms,
                            derived_live_consts,
                        )
                    })
                }),
                ChainElement::StaticMemberExpression(m) => {
                    if let Expression::Identifier(obj) = &m.object {
                        if let Some(rid) = obj.reference_id.get() {
                            if let Some(sid) = self.scoping.get_reference(rid).symbol_id() {
                                if (Some(sid) == props_sid
                                    && !is_unreported_prop(m.property.name.as_str()))
                                    || hook_results.contains(&sid)
                                    || context_syms.contains(&sid)
                                {
                                    return true;
                                }
                            }
                        }
                    }
                    self.expr_reads_live_return_val(
                        &m.object,
                        props_sid,
                        live_prop_syms,
                        comp_signals,
                        hook_results,
                        hook_parts,
                        context_syms,
                        derived_live_consts,
                    )
                }
                ChainElement::ComputedMemberExpression(m) => {
                    self.expr_reads_live_return_val(
                        &m.object,
                        props_sid,
                        live_prop_syms,
                        comp_signals,
                        hook_results,
                        hook_parts,
                        context_syms,
                        derived_live_consts,
                    ) || self.expr_reads_live_return_val(
                        &m.expression,
                        props_sid,
                        live_prop_syms,
                        comp_signals,
                        hook_results,
                        hook_parts,
                        context_syms,
                        derived_live_consts,
                    )
                }
                _ => false,
            },
            Expression::UnaryExpression(u) => self.expr_reads_live_return_val(
                &u.argument,
                props_sid,
                live_prop_syms,
                comp_signals,
                hook_results,
                hook_parts,
                context_syms,
                derived_live_consts,
            ),
            Expression::BinaryExpression(b) => {
                self.expr_reads_live_return_val(
                    &b.left,
                    props_sid,
                    live_prop_syms,
                    comp_signals,
                    hook_results,
                    hook_parts,
                    context_syms,
                    derived_live_consts,
                ) || self.expr_reads_live_return_val(
                    &b.right,
                    props_sid,
                    live_prop_syms,
                    comp_signals,
                    hook_results,
                    hook_parts,
                    context_syms,
                    derived_live_consts,
                )
            }
            Expression::LogicalExpression(l) => {
                self.expr_reads_live_return_val(
                    &l.left,
                    props_sid,
                    live_prop_syms,
                    comp_signals,
                    hook_results,
                    hook_parts,
                    context_syms,
                    derived_live_consts,
                ) || self.expr_reads_live_return_val(
                    &l.right,
                    props_sid,
                    live_prop_syms,
                    comp_signals,
                    hook_results,
                    hook_parts,
                    context_syms,
                    derived_live_consts,
                )
            }
            Expression::ConditionalExpression(c) => {
                self.expr_reads_live_return_val(
                    &c.test,
                    props_sid,
                    live_prop_syms,
                    comp_signals,
                    hook_results,
                    hook_parts,
                    context_syms,
                    derived_live_consts,
                ) || self.expr_reads_live_return_val(
                    &c.consequent,
                    props_sid,
                    live_prop_syms,
                    comp_signals,
                    hook_results,
                    hook_parts,
                    context_syms,
                    derived_live_consts,
                ) || self.expr_reads_live_return_val(
                    &c.alternate,
                    props_sid,
                    live_prop_syms,
                    comp_signals,
                    hook_results,
                    hook_parts,
                    context_syms,
                    derived_live_consts,
                )
            }
            Expression::ParenthesizedExpression(p) => self.expr_reads_live_return_val(
                &p.expression,
                props_sid,
                live_prop_syms,
                comp_signals,
                hook_results,
                hook_parts,
                context_syms,
                derived_live_consts,
            ),
            Expression::TSAsExpression(e) => self.expr_reads_live_return_val(
                &e.expression,
                props_sid,
                live_prop_syms,
                comp_signals,
                hook_results,
                hook_parts,
                context_syms,
                derived_live_consts,
            ),
            Expression::TSSatisfiesExpression(e) => self.expr_reads_live_return_val(
                &e.expression,
                props_sid,
                live_prop_syms,
                comp_signals,
                hook_results,
                hook_parts,
                context_syms,
                derived_live_consts,
            ),
            Expression::TSNonNullExpression(e) => self.expr_reads_live_return_val(
                &e.expression,
                props_sid,
                live_prop_syms,
                comp_signals,
                hook_results,
                hook_parts,
                context_syms,
                derived_live_consts,
            ),
            Expression::TemplateLiteral(t) => t.expressions.iter().any(|e| {
                self.expr_reads_live_return_val(
                    e,
                    props_sid,
                    live_prop_syms,
                    comp_signals,
                    hook_results,
                    hook_parts,
                    context_syms,
                    derived_live_consts,
                )
            }),
            Expression::SequenceExpression(s) => s.expressions.iter().any(|e| {
                self.expr_reads_live_return_val(
                    e,
                    props_sid,
                    live_prop_syms,
                    comp_signals,
                    hook_results,
                    hook_parts,
                    context_syms,
                    derived_live_consts,
                )
            }),
            _ => false,
        }
    }

    fn expr_reads_prop(
        &self,
        expr: &'a Expression<'a>,
        props_sid: Option<SymbolId>,
        live_prop_syms: &FxHashSet<SymbolId>,
    ) -> bool {
        let empty = FxHashSet::default();
        self.expr_reads_live_return_val(
            expr,
            props_sid,
            live_prop_syms,
            &empty,
            &empty,
            &empty,
            &empty,
            &empty,
        )
    }

    fn check_use_effect_cleanup(
        &self,
        cb: &'a Expression<'a>,
        props_sid: Option<SymbolId>,
        comp_prop_syms: &FxHashSet<SymbolId>,
        comp_signals: &FxHashSet<SymbolId>,
    ) -> Result<(), &'static str> {
        if props_sid.is_none() && comp_prop_syms.is_empty() && comp_signals.is_empty() {
            return Ok(());
        }
        let returned_exprs: Vec<&'a Expression<'a>> = match unwrap_expr_ast(cb) {
            Expression::Identifier(_) => return Err("use_effect_cleanup"),
            Expression::ArrowFunctionExpression(a) => match &a.body {
                ArrowFunctionBody::FunctionBody(fb) => {
                    let mut out = Vec::new();
                    for s in &fb.statements {
                        collect_direct_return_exprs(s, &mut out);
                    }
                    out
                }
                other => other.as_expression().into_iter().collect(),
            },
            Expression::FunctionExpression(f) => {
                let mut out = Vec::new();
                if let Some(fb) = &f.body {
                    for s in &fb.statements {
                        collect_direct_return_exprs(s, &mut out);
                    }
                }
                out
            }
            _ => return Ok(()),
        };
        for ret in returned_exprs {
            match unwrap_expr_ast(ret) {
                Expression::ArrowFunctionExpression(cl) => {
                    if self.arrow_body_reads_cleanup_live(cl, props_sid, comp_prop_syms, comp_signals) {
                        return Err("use_effect_cleanup");
                    }
                }
                Expression::FunctionExpression(cl) => {
                    if let Some(fb) = &cl.body {
                        if fb.statements.iter().any(|s| {
                            self.stmt_reads_cleanup_live(s, props_sid, comp_prop_syms, comp_signals)
                        }) {
                            return Err("use_effect_cleanup");
                        }
                    }
                }
                Expression::Identifier(_) if !self.state.production => {
                    return Err("use_effect_cleanup_dev_warn");
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn arrow_body_reads_cleanup_live(
        &self,
        a: &'a ArrowFunctionExpression<'a>,
        props_sid: Option<SymbolId>,
        comp_prop_syms: &FxHashSet<SymbolId>,
        comp_signals: &FxHashSet<SymbolId>,
    ) -> bool {
        match &a.body {
            ArrowFunctionBody::FunctionBody(fb) => fb
                .statements
                .iter()
                .any(|s| self.stmt_reads_cleanup_live(s, props_sid, comp_prop_syms, comp_signals)),
            other => other
                .as_expression()
                .is_some_and(|e| self.expr_reads_cleanup_live(e, props_sid, comp_prop_syms, comp_signals)),
        }
    }

    fn stmt_reads_cleanup_live(
        &self,
        stmt: &'a Statement<'a>,
        props_sid: Option<SymbolId>,
        comp_prop_syms: &FxHashSet<SymbolId>,
        comp_signals: &FxHashSet<SymbolId>,
    ) -> bool {
        match stmt {
            Statement::ExpressionStatement(e) => {
                self.expr_reads_cleanup_live(&e.expression, props_sid, comp_prop_syms, comp_signals)
            }
            Statement::ReturnStatement(r) => r.argument.as_ref().is_some_and(|e| {
                self.expr_reads_cleanup_live(e, props_sid, comp_prop_syms, comp_signals)
            }),
            Statement::VariableDeclaration(v) => v.declarations.iter().any(|d| {
                d.init.as_ref().is_some_and(|e| {
                    self.expr_reads_cleanup_live(e, props_sid, comp_prop_syms, comp_signals)
                })
            }),
            Statement::BlockStatement(b) => b
                .body
                .iter()
                .any(|s| self.stmt_reads_cleanup_live(s, props_sid, comp_prop_syms, comp_signals)),
            Statement::IfStatement(i) => {
                self.expr_reads_cleanup_live(&i.test, props_sid, comp_prop_syms, comp_signals)
                    || self.stmt_reads_cleanup_live(
                        &i.consequent,
                        props_sid,
                        comp_prop_syms,
                        comp_signals,
                    )
                    || i.alternate.as_ref().is_some_and(|a| {
                        self.stmt_reads_cleanup_live(a, props_sid, comp_prop_syms, comp_signals)
                    })
            }
            Statement::TryStatement(t) => {
                t.block
                    .body
                    .iter()
                    .any(|s| self.stmt_reads_cleanup_live(s, props_sid, comp_prop_syms, comp_signals))
                    || t.handler.as_ref().is_some_and(|h| {
                        h.body.body.iter().any(|s| {
                            self.stmt_reads_cleanup_live(s, props_sid, comp_prop_syms, comp_signals)
                        })
                    })
                    || t.finalizer.as_ref().is_some_and(|f| {
                        f.body.iter().any(|s| {
                            self.stmt_reads_cleanup_live(s, props_sid, comp_prop_syms, comp_signals)
                        })
                    })
            }
            _ => false,
        }
    }

    fn expr_reads_cleanup_live(
        &self,
        expr: &'a Expression<'a>,
        props_sid: Option<SymbolId>,
        comp_prop_syms: &FxHashSet<SymbolId>,
        comp_signals: &FxHashSet<SymbolId>,
    ) -> bool {
        match expr {
            Expression::Identifier(id) => {
                if let Some(rid) = id.reference_id.get() {
                    if let Some(sid) = self.scoping.get_reference(rid).symbol_id() {
                        return Some(sid) == props_sid || comp_prop_syms.contains(&sid);
                    }
                }
                false
            }
            Expression::CallExpression(c) => {
                if c.arguments.is_empty() {
                    if let Expression::Identifier(id) = &c.callee {
                        if let Some(rid) = id.reference_id.get() {
                            if let Some(sid) = self.scoping.get_reference(rid).symbol_id() {
                                if comp_signals.contains(&sid) {
                                    return true;
                                }
                            }
                        }
                    }
                }
                self.expr_reads_cleanup_live(&c.callee, props_sid, comp_prop_syms, comp_signals)
                    || c.arguments.iter().any(|a| {
                        a.as_expression().is_some_and(|e| {
                            self.expr_reads_cleanup_live(e, props_sid, comp_prop_syms, comp_signals)
                        })
                    })
            }
            Expression::StaticMemberExpression(m) => {
                self.expr_reads_cleanup_live(&m.object, props_sid, comp_prop_syms, comp_signals)
            }
            Expression::ComputedMemberExpression(m) => {
                self.expr_reads_cleanup_live(&m.object, props_sid, comp_prop_syms, comp_signals)
                    || self.expr_reads_cleanup_live(
                        &m.expression,
                        props_sid,
                        comp_prop_syms,
                        comp_signals,
                    )
            }
            Expression::ChainExpression(c) => match &c.expression {
                ChainElement::CallExpression(call) => {
                    self.expr_reads_cleanup_live(&call.callee, props_sid, comp_prop_syms, comp_signals)
                        || call.arguments.iter().any(|a| {
                            a.as_expression().is_some_and(|e| {
                                self.expr_reads_cleanup_live(e, props_sid, comp_prop_syms, comp_signals)
                            })
                        })
                }
                ChainElement::StaticMemberExpression(m) => {
                    self.expr_reads_cleanup_live(&m.object, props_sid, comp_prop_syms, comp_signals)
                }
                ChainElement::ComputedMemberExpression(m) => {
                    self.expr_reads_cleanup_live(&m.object, props_sid, comp_prop_syms, comp_signals)
                        || self.expr_reads_cleanup_live(
                            &m.expression,
                            props_sid,
                            comp_prop_syms,
                            comp_signals,
                        )
                }
                _ => false,
            },
            Expression::ArrowFunctionExpression(a) => {
                self.arrow_body_reads_cleanup_live(a, props_sid, comp_prop_syms, comp_signals)
            }
            Expression::FunctionExpression(f) => f.body.as_ref().is_some_and(|fb| {
                fb.statements.iter().any(|s| {
                    self.stmt_reads_cleanup_live(s, props_sid, comp_prop_syms, comp_signals)
                })
            }),
            Expression::BinaryExpression(b) => {
                self.expr_reads_cleanup_live(&b.left, props_sid, comp_prop_syms, comp_signals)
                    || self.expr_reads_cleanup_live(&b.right, props_sid, comp_prop_syms, comp_signals)
            }
            Expression::LogicalExpression(l) => {
                self.expr_reads_cleanup_live(&l.left, props_sid, comp_prop_syms, comp_signals)
                    || self.expr_reads_cleanup_live(&l.right, props_sid, comp_prop_syms, comp_signals)
            }
            Expression::ConditionalExpression(c) => {
                self.expr_reads_cleanup_live(&c.test, props_sid, comp_prop_syms, comp_signals)
                    || self.expr_reads_cleanup_live(
                        &c.consequent,
                        props_sid,
                        comp_prop_syms,
                        comp_signals,
                    )
                    || self.expr_reads_cleanup_live(
                        &c.alternate,
                        props_sid,
                        comp_prop_syms,
                        comp_signals,
                    )
            }
            Expression::UnaryExpression(u) => {
                self.expr_reads_cleanup_live(&u.argument, props_sid, comp_prop_syms, comp_signals)
            }
            Expression::ParenthesizedExpression(p) => {
                self.expr_reads_cleanup_live(&p.expression, props_sid, comp_prop_syms, comp_signals)
            }
            Expression::AssignmentExpression(a) => {
                self.expr_reads_cleanup_live(&a.right, props_sid, comp_prop_syms, comp_signals)
            }
            Expression::SequenceExpression(s) => s.expressions.iter().any(|e| {
                self.expr_reads_cleanup_live(e, props_sid, comp_prop_syms, comp_signals)
            }),
            Expression::TemplateLiteral(t) => t.expressions.iter().any(|e| {
                self.expr_reads_cleanup_live(e, props_sid, comp_prop_syms, comp_signals)
            }),
            Expression::ArrayExpression(a) => a.elements.iter().any(|el| {
                el.as_expression().is_some_and(|e| {
                    self.expr_reads_cleanup_live(e, props_sid, comp_prop_syms, comp_signals)
                })
            }),
            Expression::ObjectExpression(o) => o.properties.iter().any(|p| match p {
                ObjectPropertyKind::ObjectProperty(prop) => self.expr_reads_cleanup_live(
                    &prop.value,
                    props_sid,
                    comp_prop_syms,
                    comp_signals,
                ),
                ObjectPropertyKind::SpreadProperty(s) => self.expr_reads_cleanup_live(
                    &s.argument,
                    props_sid,
                    comp_prop_syms,
                    comp_signals,
                ),
                _ => false,
            }),
            _ => false,
        }
    }

    fn scan_expr(&mut self, expr: &'a Expression<'a>, in_component: bool) -> Result<(), &'static str> {
        match expr {
            Expression::Identifier(id) => {
                self.state.record_name(id.name.as_str());
            }
            Expression::JSXElement(el) => {
                self.res.has_jsx = true;
                self.scan_jsx_element(el, &mut Vec::new())?;
            }
            Expression::JSXFragment(fr) => {
                self.res.has_jsx = true;
                self.res.jsx_spans.push((fr.span.start, fr.span.end));
                for ch in &fr.children {
                    self.scan_jsx_child(ch, &mut Vec::new())?;
                }
            }
            Expression::ArrowFunctionExpression(a) => self.scan_arrow(a)?,
            Expression::FunctionExpression(f) => self.scan_function(f)?,
            Expression::CallExpression(c) => {
                // Check `.map()` / `.flatMap()` returning JSX -> mark row key element
                if let Expression::StaticMemberExpression(m) = &c.callee {
                    if matches!(m.property.name.as_str(), "map" | "flatMap") {
                        if let Some(cb) = c.arguments.first().and_then(|a| a.as_expression()) {
                            if let Some(ret_el) = direct_returned_jsx_element(cb) {
                                if element_has_key_attr(ret_el).is_some() {
                                    self.res.row_key_elements.insert(ret_el.span.start);
                                } else if !self.state.ssr && !self.state.production {
                                    // Unkeyed .map() in non-production -> bail so Babel prints ERR_MISSING_KEY
                                    return Err("unkeyed_map_dev_warn");
                                }
                            }
                        }
                    }
                }
                self.scan_expr(&c.callee, in_component)?;
                for arg in &c.arguments {
                    match arg {
                        Argument::SpreadElement(s) => self.scan_expr(&s.argument, in_component)?,
                        _ => {
                            if let Some(e) = arg.as_expression() {
                                self.scan_expr(e, in_component)?;
                            }
                        }
                    }
                }
            }
            Expression::NewExpression(n) => {
                self.scan_expr(&n.callee, in_component)?;
                for arg in &n.arguments {
                    if let Some(e) = arg.as_expression() {
                        self.scan_expr(e, in_component)?;
                    }
                }
            }
            Expression::ConditionalExpression(c) => {
                self.scan_expr(&c.test, in_component)?;
                self.scan_expr(&c.consequent, in_component)?;
                self.scan_expr(&c.alternate, in_component)?;
            }
            Expression::LogicalExpression(l) => {
                self.scan_expr(&l.left, in_component)?;
                self.scan_expr(&l.right, in_component)?;
            }
            Expression::BinaryExpression(b) => {
                self.scan_expr(&b.left, in_component)?;
                self.scan_expr(&b.right, in_component)?;
            }
            Expression::UnaryExpression(u) => self.scan_expr(&u.argument, in_component)?,
            Expression::UpdateExpression(_) => {}
            Expression::AssignmentExpression(a) => self.scan_expr(&a.right, in_component)?,
            Expression::SequenceExpression(s) => {
                for e in &s.expressions {
                    self.scan_expr(e, in_component)?;
                }
            }
            Expression::ParenthesizedExpression(p) => self.scan_expr(&p.expression, in_component)?,
            Expression::ArrayExpression(a) => {
                for el in &a.elements {
                    match el {
                        ArrayExpressionElement::SpreadElement(s) => {
                            self.scan_expr(&s.argument, in_component)?;
                        }
                        _ => {
                            if let Some(e) = el.as_expression() {
                                self.scan_expr(e, in_component)?;
                            }
                        }
                    }
                }
            }
            Expression::ObjectExpression(o) => {
                for prop in &o.properties {
                    match prop {
                        ObjectPropertyKind::ObjectProperty(p) => {
                            self.scan_expr(&p.value, in_component)?;
                        }
                        ObjectPropertyKind::MethodProperty(m) => {
                            self.scan_function(&m.value)?;
                        }
                        ObjectPropertyKind::SpreadProperty(s) => {
                            self.scan_expr(&s.argument, in_component)?;
                        }
                    }
                }
            }
            Expression::TemplateLiteral(t) => {
                for e in &t.expressions {
                    self.scan_expr(e, in_component)?;
                }
            }
            Expression::TaggedTemplateExpression(t) => {
                self.scan_expr(&t.tag, in_component)?;
                for e in &t.quasi.expressions {
                    self.scan_expr(e, in_component)?;
                }
            }
            Expression::StaticMemberExpression(m) => self.scan_expr(&m.object, in_component)?,
            Expression::ComputedMemberExpression(m) => {
                self.scan_expr(&m.object, in_component)?;
                self.scan_expr(&m.expression, in_component)?;
            }
            Expression::ChainExpression(c) => match &c.expression {
                ChainElement::CallExpression(call) => {
                    if let Expression::StaticMemberExpression(m) = &call.callee {
                        if matches!(m.property.name.as_str(), "map" | "flatMap") {
                            if let Some(cb) = call.arguments.first().and_then(|a| a.as_expression())
                            {
                                if let Some(ret_el) = direct_returned_jsx_element(cb) {
                                    if element_has_key_attr(ret_el).is_some() {
                                        self.res.row_key_elements.insert(ret_el.span.start);
                                    } else if !self.state.ssr && !self.state.production {
                                        return Err("unkeyed_map_dev_warn");
                                    }
                                }
                            }
                        }
                    }
                    self.scan_expr(&call.callee, in_component)?;
                    for a in &call.arguments {
                        if let Some(e) = a.as_expression() {
                            self.scan_expr(e, in_component)?;
                        }
                    }
                }
                ChainElement::StaticMemberExpression(m) => self.scan_expr(&m.object, in_component)?,
                ChainElement::ComputedMemberExpression(m) => {
                    self.scan_expr(&m.object, in_component)?;
                    self.scan_expr(&m.expression, in_component)?;
                }
                _ => {}
            },
            Expression::AwaitExpression(a) => self.scan_expr(&a.argument, in_component)?,
            Expression::TSAsExpression(e) => self.scan_expr(&e.expression, in_component)?,
            Expression::TSSatisfiesExpression(e) => self.scan_expr(&e.expression, in_component)?,
            Expression::TSNonNullExpression(e) => self.scan_expr(&e.expression, in_component)?,
            _ => {}
        }
        Ok(())
    }

    fn scan_jsx_element(
        &mut self,
        el: &'a JSXElement<'a>,
        ancestors: &mut Vec<(String, Namespace)>,
    ) -> Result<(), &'static str> {
        self.res.jsx_spans.push((el.span.start, el.span.end));

        match &el.opening_element.name {
            JSXElementName::Identifier(id) => self.state.record_name(id.name.as_str()),
            JSXElementName::IdentifierReference(id) => {
                self.state.record_name(id.name.as_str());
                // Check `constantTag` (`const Tag = 'select'` -> `<Tag>`)
                if let Some(ref_id) = id.reference_id.get() {
                    if let Some(sid) = self.scoping.get_reference(ref_id).symbol_id() {
                        if self.constant_string_tags.contains_key(&sid) {
                            return Err("constant_tag");
                        }
                    }
                }
            }
            JSXElementName::NamespacedName(_) => return Err("jsx_namespaced_tag"),
            _ => {}
        }

        let is_comp = is_component_element(el);
        let tag_opt = if !is_comp {
            jsx_element_name_str(&el.opening_element.name)
        } else {
            None
        };

        // Check `spreadChildren`: empty non-void host element with spread attribute -> bail
        if let Some(tag) = &tag_opt {
            if tag == "noscript" && !self.state.ssr {
                self.res.noscript_spans.push(el.span.start);
            }
            if !is_safe_tag_name(tag) {
                return Err("unsafe_tag_name");
            }
            let has_spread = el
                .opening_element
                .attributes
                .iter()
                .any(|a| matches!(a, JSXAttributeItem::SpreadAttribute(_)));
            if has_spread
                && el.children.is_empty()
                && !is_void_element(tag)
                && !matches!(tag.as_str(), "textarea" | "noscript" | "template")
            {
                return Err("spread_children_host");
            }
            // Check nesting rules
            let parent_ns = ancestors.last().map(|&(_, ns)| ns);
            let ns = element_namespace(parent_ns, tag);
            if has_invalid_nesting(ancestors, tag, ns) {
                return Err("invalid_html_nesting");
            }
            // Check static attribute security rules
            for item in &el.opening_element.attributes {
                if let JSXAttributeItem::Attribute(a) = item {
                    let raw = attr_raw_name(&a.name);
                    if is_refused_attr(&raw) {
                        return Err("refused_attr");
                    }
                    if is_inner_html_prop(&raw) {
                        if matches!(a.value, Some(JSXAttributeValue::StringLiteral(_))) {
                            return Err("string_inner_html");
                        }
                    }
                    if is_url_attr(&raw) {
                        if let Some(JSXAttributeValue::StringLiteral(s)) = &a.value {
                            let raw_str = s.value.as_str().ok_or("lone_surrogate")?;
                            let decoded =
                                decode_jsx_entities(raw_str).ok_or("unknown_jsx_entity")?;
                            if is_unsafe_url(&decoded) {
                                return Err("unsafe_static_url");
                            }
                        }
                    }
                    if !raw.contains(':') && !raw.contains('|') && !is_safe_attr_name(&raw) {
                        return Err("unsafe_attr_name");
                    }
                }
            }
            let enc = static_string_attr_value(el, "encoding");
            let child_ns = child_namespace(ns, tag, enc.as_deref());
            // Scan attributes
            for item in &el.opening_element.attributes {
                self.scan_jsx_attr(item)?;
            }
            ancestors.push((tag.clone(), child_ns));
            if tag != "noscript" || self.state.ssr {
                for ch in &el.children {
                    self.scan_jsx_child(ch, ancestors)?;
                }
            }
            ancestors.pop();
        } else {
            for item in &el.opening_element.attributes {
                self.scan_jsx_attr(item)?;
            }
            // Component resets HTML nesting ancestor stack
            let mut fresh = Vec::new();
            for ch in &el.children {
                self.scan_jsx_child(ch, &mut fresh)?;
            }
        }
        Ok(())
    }

    fn scan_jsx_attr(&mut self, item: &'a JSXAttributeItem<'a>) -> Result<(), &'static str> {
        match item {
            JSXAttributeItem::Attribute(a) => {
                if let Some(val) = &a.value {
                    match val {
                        JSXAttributeValue::ExpressionContainer(ec) => {
                            if let Some(e) = ec.expression.as_expression() {
                                self.scan_expr(e, false)?;
                            }
                        }
                        JSXAttributeValue::Element(e) => {
                            self.scan_jsx_element(e, &mut Vec::new())?;
                        }
                        JSXAttributeValue::Fragment(f) => {
                            self.res.jsx_spans.push((f.span.start, f.span.end));
                            for ch in &f.children {
                                self.scan_jsx_child(ch, &mut Vec::new())?;
                            }
                        }
                        JSXAttributeValue::StringLiteral(s) => {
                            let raw_str = s.value.as_str().ok_or("lone_surrogate")?;
                            if decode_jsx_entities(raw_str).is_none() {
                                return Err("unknown_jsx_entity");
                            }
                        }
                    }
                }
            }
            JSXAttributeItem::SpreadAttribute(s) => self.scan_expr(&s.argument, false)?,
        }
        Ok(())
    }

    fn scan_jsx_child(
        &mut self,
        ch: &'a JSXChild<'a>,
        ancestors: &mut Vec<(String, Namespace)>,
    ) -> Result<(), &'static str> {
        match ch {
            JSXChild::Element(e) => self.scan_jsx_element(e, ancestors)?,
            JSXChild::Fragment(f) => {
                self.res.jsx_spans.push((f.span.start, f.span.end));
                for c in &f.children {
                    self.scan_jsx_child(c, ancestors)?;
                }
            }
            JSXChild::ExpressionContainer(ec) => {
                if let Some(e) = ec.expression.as_expression() {
                    self.scan_expr(e, false)?;
                }
            }
            JSXChild::Spread(_) => return Err("jsx_spread_child"),
            JSXChild::Text(t) => {
                if decode_jsx_entities(t.value.as_str()).is_none() {
                    return Err("unknown_jsx_entity");
                }
            }
        }
        Ok(())
    }
}

fn is_lowercase_html_tag(s: &str) -> bool {
    let mut chars = s.chars();
    let Some(first) = chars.next() else { return false; };
    first.is_ascii_lowercase()
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn body_contains_jsx_opt(body: Option<&FunctionBody<'_>>) -> bool {
    body.is_some_and(body_contains_jsx)
}

fn body_contains_jsx(body: &FunctionBody<'_>) -> bool {
    body.statements.iter().any(stmt_contains_jsx)
}

fn stmt_contains_jsx(stmt: &Statement<'_>) -> bool {
    match stmt {
        Statement::ReturnStatement(r) => r.argument.as_ref().is_some_and(expr_contains_jsx),
        Statement::ExpressionStatement(e) => expr_contains_jsx(&e.expression),
        Statement::VariableDeclaration(v) => v
            .declarations
            .iter()
            .any(|d| d.init.as_ref().is_some_and(expr_contains_jsx)),
        Statement::BlockStatement(b) => b.body.iter().any(stmt_contains_jsx),
            Statement::IfStatement(i) => {
                stmt_contains_jsx(&i.consequent)
                    || i.alternate.as_ref().is_some_and(stmt_contains_jsx)
            }
        Statement::SwitchStatement(sw) => sw
            .cases
            .iter()
            .any(|c| c.consequent.iter().any(stmt_contains_jsx)),
        Statement::ForStatement(f) => stmt_contains_jsx(&f.body),
        Statement::ForOfStatement(f) => stmt_contains_jsx(&f.body),
        Statement::ForInStatement(f) => stmt_contains_jsx(&f.body),
        Statement::WhileStatement(w) => stmt_contains_jsx(&w.body),
        Statement::TryStatement(t) => {
            t.block.body.iter().any(stmt_contains_jsx)
                || t.handler
                    .as_ref()
                    .is_some_and(|h| h.body.body.iter().any(stmt_contains_jsx))
        }
        _ => false,
    }
}

fn expr_contains_jsx(expr: &Expression<'_>) -> bool {
    match expr {
        Expression::JSXElement(_) | Expression::JSXFragment(_) => true,
        Expression::ParenthesizedExpression(p) => expr_contains_jsx(&p.expression),
        Expression::ConditionalExpression(c) => {
            expr_contains_jsx(&c.consequent) || expr_contains_jsx(&c.alternate)
        }
        Expression::LogicalExpression(l) => {
            expr_contains_jsx(&l.left) || expr_contains_jsx(&l.right)
        }
        Expression::CallExpression(c) => {
            expr_contains_jsx(&c.callee)
                || c.arguments
                    .iter()
                    .any(|a| a.as_expression().is_some_and(expr_contains_jsx))
        }
        Expression::ArrayExpression(a) => a
            .elements
            .iter()
            .any(|e| e.as_expression().is_some_and(expr_contains_jsx)),
        Expression::ObjectExpression(o) => o.properties.iter().any(|p| match p {
            ObjectPropertyKind::ObjectProperty(prop) => expr_contains_jsx(&prop.value),
            ObjectPropertyKind::MethodProperty(m) => body_contains_jsx_opt(m.value.body.as_deref()),
            ObjectPropertyKind::SpreadProperty(s) => expr_contains_jsx(&s.argument),
        }),
        Expression::SequenceExpression(s) => s.expressions.iter().any(expr_contains_jsx),
        Expression::TSAsExpression(e) => expr_contains_jsx(&e.expression),
        Expression::TSSatisfiesExpression(e) => expr_contains_jsx(&e.expression),
        Expression::TSNonNullExpression(e) => expr_contains_jsx(&e.expression),
        _ => false,
    }
}

fn body_calls_h(body: &FunctionBody<'_>, h_locals: &FxHashSet<String>) -> bool {
    if h_locals.is_empty() {
        return false;
    }
    body.statements.iter().any(|s| match s {
        Statement::ReturnStatement(r) => r.argument.as_ref().is_some_and(|e| match e {
            Expression::CallExpression(c) => {
                matches!(&c.callee, Expression::Identifier(id) if h_locals.contains(id.name.as_str()))
            }
            _ => false,
        }),
        _ => false,
    })
}

fn is_unlive_what_hook(name: &str) -> bool {
    matches!(
        name,
        "useRef"
            | "useCallback"
            | "useId"
            | "useEffect"
            | "useContext"
            | "useParams"
            | "useSearch"
            | "useRoute"
            | "useNavigate"
    )
}

fn is_unreported_prop(name: &str) -> bool {
    matches!(name, "children" | "params" | "route")
}

fn unwrap_expr_ast<'a>(mut expr: &'a Expression<'a>) -> &'a Expression<'a> {
    loop {
        match expr {
            Expression::ParenthesizedExpression(p) => expr = &p.expression,
            Expression::TSAsExpression(e) => expr = &e.expression,
            Expression::TSSatisfiesExpression(e) => expr = &e.expression,
            Expression::TSNonNullExpression(e) => expr = &e.expression,
            _ => return expr,
        }
    }
}

fn collect_first_signal_sym(pat: &BindingPattern<'_>, out: &mut FxHashSet<SymbolId>) {
    match pat {
        BindingPattern::BindingIdentifier(id) => {
            if let Some(sid) = id.symbol_id.get() {
                out.insert(sid);
            }
        }
        BindingPattern::ArrayPattern(arr) => {
            if let Some(Some(BindingPattern::BindingIdentifier(id))) =
                arr.elements.first().map(|el| el.as_binding_pattern())
            {
                if let Some(sid) = id.symbol_id.get() {
                    out.insert(sid);
                }
            }
        }
        _ => {}
    }
}

fn collect_pattern_syms(pat: &BindingPattern<'_>, out: &mut FxHashSet<SymbolId>) {
    match pat {
        BindingPattern::BindingIdentifier(id) => {
            if let Some(sid) = id.symbol_id.get() {
                out.insert(sid);
            }
        }
        BindingPattern::ObjectPattern(obj) => {
            for p in &obj.properties {
                collect_pattern_syms(&p.value, out);
            }
            if let Some(rest) = &obj.rest {
                collect_pattern_syms(&rest.argument, out);
            }
        }
        BindingPattern::ArrayPattern(arr) => {
            for el in &arr.elements {
                if let Some(bp) = el.as_binding_pattern() {
                    collect_pattern_syms(bp, out);
                }
            }
            if let Some(rest) = &arr.rest {
                collect_pattern_syms(&rest.argument, out);
            }
        }
        BindingPattern::AssignmentPattern(ap) => collect_pattern_syms(&ap.left, out),
    }
}

fn static_expr_prop_name(expr: &Expression<'_>) -> Option<String> {
    match expr {
        Expression::StringLiteral(s) => s.value.as_str().map(|v| v.to_string()),
        Expression::NumericLiteral(n) => Some(n.value.to_string()),
        _ => None,
    }
}

fn stmt_holds_return(stmt: &Statement<'_>) -> bool {
    match stmt {
        Statement::ReturnStatement(_) => true,
        Statement::BlockStatement(b) => b.body.iter().any(stmt_holds_return),
        Statement::IfStatement(i) => {
            stmt_holds_return(&i.consequent)
                || i.alternate.as_ref().is_some_and(stmt_holds_return)
        }
        Statement::SwitchStatement(sw) => sw
            .cases
            .iter()
            .any(|c| c.consequent.iter().any(stmt_holds_return)),
        Statement::ForStatement(f) => stmt_holds_return(&f.body),
        Statement::ForOfStatement(f) => stmt_holds_return(&f.body),
        Statement::ForInStatement(f) => stmt_holds_return(&f.body),
        Statement::WhileStatement(w) => stmt_holds_return(&w.body),
        Statement::DoWhileStatement(w) => stmt_holds_return(&w.body),
        Statement::TryStatement(t) => {
            t.block.body.iter().any(stmt_holds_return)
                || t.handler
                    .as_ref()
                    .is_some_and(|h| h.body.body.iter().any(stmt_holds_return))
                || t.finalizer
                    .as_ref()
                    .is_some_and(|f| f.body.iter().any(stmt_holds_return))
        }
        Statement::LabeledStatement(l) => stmt_holds_return(&l.body),
        _ => false,
    }
}

fn collect_branch_tests<'a>(stmt: &'a Statement<'a>, out: &mut Vec<&'a Expression<'a>>) {
    match stmt {
        Statement::ReturnStatement(r) => {
            if let Some(arg) = &r.argument {
                match unwrap_expr_ast(arg) {
                    Expression::ConditionalExpression(c) => out.push(&c.test),
                    Expression::LogicalExpression(l) => out.push(&l.left),
                    _ => {}
                }
            }
        }
        Statement::IfStatement(i) => {
            if stmt_holds_return(stmt) {
                out.push(&i.test);
            }
            collect_branch_tests(&i.consequent, out);
            if let Some(alt) = &i.alternate {
                collect_branch_tests(alt, out);
            }
        }
        Statement::BlockStatement(b) => {
            for s in &b.body {
                collect_branch_tests(s, out);
            }
        }
        Statement::SwitchStatement(sw) => {
            if stmt_holds_return(stmt) {
                out.push(&sw.discriminant);
            }
            for c in &sw.cases {
                for s in &c.consequent {
                    collect_branch_tests(s, out);
                }
            }
        }
        Statement::ForStatement(f) => {
            if stmt_holds_return(stmt) {
                if let Some(t) = &f.test {
                    out.push(t);
                }
            }
            collect_branch_tests(&f.body, out);
        }
        Statement::ForOfStatement(f) => {
            if stmt_holds_return(stmt) {
                out.push(&f.right);
            }
            collect_branch_tests(&f.body, out);
        }
        Statement::ForInStatement(f) => {
            if stmt_holds_return(stmt) {
                out.push(&f.right);
            }
            collect_branch_tests(&f.body, out);
        }
        Statement::WhileStatement(w) => {
            if stmt_holds_return(stmt) {
                out.push(&w.test);
            }
            collect_branch_tests(&w.body, out);
        }
        Statement::DoWhileStatement(w) => {
            if stmt_holds_return(stmt) {
                out.push(&w.test);
            }
            collect_branch_tests(&w.body, out);
        }
        Statement::TryStatement(t) => {
            for s in &t.block.body {
                collect_branch_tests(s, out);
            }
            if let Some(h) = &t.handler {
                for s in &h.body.body {
                    collect_branch_tests(s, out);
                }
            }
            if let Some(f) = &t.finalizer {
                for s in &f.body {
                    collect_branch_tests(s, out);
                }
            }
        }
        Statement::LabeledStatement(l) => collect_branch_tests(&l.body, out),
        _ => {}
    }
}

fn collect_direct_return_exprs<'a>(stmt: &'a Statement<'a>, out: &mut Vec<&'a Expression<'a>>) {
    match stmt {
        Statement::ReturnStatement(r) => {
            if let Some(arg) = &r.argument {
                out.push(arg);
            }
        }
        Statement::BlockStatement(b) => {
            for s in &b.body {
                collect_direct_return_exprs(s, out);
            }
        }
        Statement::IfStatement(i) => {
            collect_direct_return_exprs(&i.consequent, out);
            if let Some(alt) = &i.alternate {
                collect_direct_return_exprs(alt, out);
            }
        }
        Statement::SwitchStatement(sw) => {
            for c in &sw.cases {
                for s in &c.consequent {
                    collect_direct_return_exprs(s, out);
                }
            }
        }
        Statement::TryStatement(t) => {
            for s in &t.block.body {
                collect_direct_return_exprs(s, out);
            }
            if let Some(h) = &t.handler {
                for s in &h.body.body {
                    collect_direct_return_exprs(s, out);
                }
            }
            if let Some(f) = &t.finalizer {
                for s in &f.body {
                    collect_direct_return_exprs(s, out);
                }
            }
        }
        _ => {}
    }
}

pub fn direct_returned_jsx_element<'a>(cb: &'a Expression<'a>) -> Option<&'a JSXElement<'a>> {
    match cb {
        Expression::ArrowFunctionExpression(a) => match &a.body {
            ArrowFunctionBody::FunctionBody(fb) => {
                if let Some(Statement::ReturnStatement(r)) = fb.statements.last() {
                    if let Some(arg) = &r.argument {
                        return unwrap_paren_jsx_el(arg);
                    }
                }
                None
            }
            other => other.as_expression().and_then(unwrap_paren_jsx_el),
        },
        Expression::FunctionExpression(f) => {
            if let Some(body) = &f.body {
                if let Some(Statement::ReturnStatement(r)) = body.statements.last() {
                    if let Some(arg) = &r.argument {
                        return unwrap_paren_jsx_el(arg);
                    }
                }
            }
            None
        }
        _ => None,
    }
}

pub fn unwrap_paren_jsx_el<'a>(expr: &'a Expression<'a>) -> Option<&'a JSXElement<'a>> {
    match expr {
        Expression::JSXElement(el) => Some(el),
        Expression::ParenthesizedExpression(p) => unwrap_paren_jsx_el(&p.expression),
        _ => None,
    }
}
