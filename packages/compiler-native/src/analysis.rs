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

pub struct AnalysisResult {
    pub has_jsx: bool,
    pub imported_symbols: FxHashSet<SymbolId>,
    pub imported_names: FxHashSet<String>,
    pub what_imports: FxHashSet<String>,
    pub foreign_imports: FxHashSet<String>,
    pub control_flow_aliases: FxHashMap<String, ControlFlowKind>,
    pub signal_symbols: FxHashSet<SymbolId>,
    pub signal_names: FxHashSet<String>,
    pub plain_fn_components: FxHashSet<SymbolId>,
    pub static_const_symbols: FxHashSet<SymbolId>,
    /// `SymbolId` of plain `(props)` component parameter -> component function span.
    pub props_param_symbols: FxHashSet<SymbolId>,
    /// `SymbolId` of destructured `({ a, b })` local bindings -> `(props_param_name, key)`.
    pub destructured_prop_bindings: FxHashMap<SymbolId, (String, String)>,
    /// Parameter pattern rewrites for simple flat destructured component props.
    pub destructured_params: Vec<DestructuredPropsInfo>,
    /// Start offsets of `JSXElement` nodes that are direct keyed `.map()` row roots.
    pub row_key_elements: FxHashSet<u32>,
    /// Byte spans of all JSX roots/elements so O(1) range check tells whether an expr holds JSX.
    pub jsx_spans: Vec<(u32, u32)>,
    /// Byte spans of `<noscript>` children ranges to empty on client DOM target.
    pub noscript_spans: Vec<u32>,
}

impl AnalysisResult {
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
        plain_fn_components: FxHashSet::default(),
        static_const_symbols: FxHashSet::default(),
        props_param_symbols: FxHashSet::default(),
        destructured_prop_bindings: FxHashMap::default(),
        destructured_params: Vec::new(),
        row_key_elements: FxHashSet::default(),
        jsx_spans: Vec::new(),
        noscript_spans: Vec::new(),
    };

    // 1. Scan top-level imports & check bailout import sources
    let mut signal_creator_locals: FxHashSet<String> = FxHashSet::default();
    let mut use_effect_locals: FxHashSet<String> = FxHashSet::default();
    let mut use_context_locals: FxHashSet<String> = FxHashSet::default();
    let mut h_locals: FxHashSet<String> = FxHashSet::default();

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
                            if is_signal_creator(orig) {
                                signal_creator_locals.insert(local_name.to_string());
                            }
                            if orig == "useEffect" {
                                use_effect_locals.insert(local_name.to_string());
                            }
                            if orig == "useContext" {
                                use_context_locals.insert(local_name.to_string());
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
        use_effect_locals: &use_effect_locals,
        use_context_locals: &use_context_locals,
        h_locals: &h_locals,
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
    use_effect_locals: &'b FxHashSet<String>,
    use_context_locals: &'b FxHashSet<String>,
    h_locals: &'b FxHashSet<String>,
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
                if let Expression::CallExpression(call) = init {
                    if self.is_signal_creator_callee(&call.callee) {
                        self.record_signal_binding(&d.id);
                    } else if in_component {
                        if let Expression::Identifier(id) = &call.callee {
                            let cname = id.name.as_str();
                            // Custom hook call (`const x = useFoo()`) -> triggers `markHookResults`
                            if self.use_context_locals.contains(cname) || cname == "useContext" {
                                return Err("use_context_in_component");
                            }
                            if cname.starts_with("use")
                                && cname.chars().nth(3).is_some_and(|c| c.is_ascii_uppercase())
                                && !is_signal_creator(cname)
                                && !matches!(
                                    cname,
                                    "useEffect"
                                        | "useLayoutEffect"
                                        | "useRef"
                                        | "useCallback"
                                        | "useId"
                                        | "useTransition"
                                        | "useMemo"
                                )
                            {
                                return Err("custom_hook_in_component");
                            }
                        }
                    }
                }
                // Check `const x = props.y` alias or `const { ... } = props` destructuring in component
                if in_component {
                    if is_props_member_or_ident(init, &self.res.props_param_symbols) {
                        return Err("prop_alias_or_body_destructure");
                    }
                }
                // Reassigned `let` in component body -> `memoLiveLets`
                if in_component && v.kind == VariableDeclarationKind::Let {
                    if let BindingPattern::BindingIdentifier(id) = &d.id {
                        if let Some(sid) = id.symbol_id.get() {
                            if self.scoping.symbol_is_mutated(sid) {
                                return Err("live_let_in_component");
                            }
                        }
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
            } else if in_component && v.kind == VariableDeclarationKind::Let {
                if let BindingPattern::BindingIdentifier(id) = &d.id {
                    if let Some(sid) = id.symbol_id.get() {
                        if self.scoping.symbol_is_mutated(sid) {
                            return Err("live_let_in_component");
                        }
                    }
                }
            }
        }
        Ok(())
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

        let has_jsx_in_body = body_contains_jsx(body);
        let is_component = has_jsx_in_body || (!self.state.framework_file && body_calls_h(body, self.h_locals));
        if !has_jsx_in_body && is_component {
            // Non-JSX component using h() -> bail out if it has props destructuring/returns
            if !f.params.items.is_empty() {
                return Err("non_jsx_component");
            }
        }

        if has_jsx_in_body {
            self.check_component_function(&f.params, &body.statements, None)?;
        }

        for s in &body.statements {
            self.scan_stmt(s, has_jsx_in_body)?;
        }
        Ok(())
    }

    fn scan_arrow(&mut self, a: &'a ArrowFunctionExpression<'a>) -> Result<(), &'static str> {
        for p in &a.params.items {
            self.record_pattern_names(&p.pattern);
        }
        let is_map_cb = self.is_arrow_map_callback(a.node_id.get());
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
                if has_jsx_in_body && !is_map_cb {
                    self.check_component_function(&a.params, &fb.statements, None)?;
                }
                for s in &fb.statements {
                    self.scan_stmt(s, has_jsx_in_body && !is_map_cb)?;
                }
            }
            other => {
                if let Some(expr) = other.as_expression() {
                    let has_jsx_in_body = expr_contains_jsx(expr);
                    if has_jsx_in_body && !is_map_cb {
                        self.check_component_function(&a.params, &[], Some(expr))?;
                    }
                    self.scan_expr(expr, has_jsx_in_body && !is_map_cb)?;
                }
            }
        }
        Ok(())
    }

    fn is_arrow_map_callback(&self, node_id: oxc_syntax::node::NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let parent = nodes.parent_node(node_id);
        match parent.kind() {
            oxc_ast::AstKind::CallExpression(call) => {
                if let Expression::StaticMemberExpression(m) = &call.callee {
                    matches!(m.property.name.as_str(), "map" | "flatMap")
                } else {
                    false
                }
            }
            _ => false,
        }
    }

    fn check_component_function(
        &mut self,
        params: &'a FormalParameters<'a>,
        stmts: &'a [Statement<'a>],
        arrow_expr_body: Option<&'a Expression<'a>>,
    ) -> Result<(), &'static str> {
        // Check props parameter
        if let Some(first_param) = params.items.first() {
            match &first_param.pattern {
                BindingPattern::BindingIdentifier(id) => {
                    if let Some(sid) = id.symbol_id.get() {
                        if self.scoping.symbol_is_mutated(sid) {
                            return Err("mutated_props_param");
                        }
                        self.res.props_param_symbols.insert(sid);
                        // Check for `props.a.b` (markPropFieldReads) or `{ ...props }` in object literal
                        self.check_props_param_uses(sid)?;
                    }
                }
                BindingPattern::ObjectPattern(obj) => {
                    // Support simple flat destructured props: `({ title, children, onClick })`
                    // without rest, computed keys, nested patterns, or defaults!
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
                        self.res
                            .destructured_prop_bindings
                            .insert(sid, (param_name.clone(), key.clone()));
                    }
                    self.res.destructured_params.push(DestructuredPropsInfo {
                        pattern_span: obj.span,
                        param_name,
                    });
                }
                _ => return Err("props_non_ident_pattern"),
            }
        }

        // Check live-returns conditions:
        // 1. Expression arrow returning conditional/logical (`(p) => p.ok ? <A/> : <B/>`)
        if let Some(expr) = arrow_expr_body {
            if matches!(
                expr,
                Expression::ConditionalExpression(_) | Expression::LogicalExpression(_)
            ) {
                return Err("live_return_arrow_branch");
            }
        }
        // 2. Multiple returns, or `if`/`switch` containing `return`, or returned non-JSX call with object literal (`liveHelperArgs`)
        let mut return_count = 0usize;
        for s in stmts {
            count_direct_returns(s, &mut return_count)?;
        }
        if return_count > 1 {
            return Err("live_return_multi");
        }
        // If single return is a Conditional/Logical expression in component body (`return cond ? <A/> : <B/>`)
        for s in stmts {
            if let Statement::ReturnStatement(r) = s {
                if let Some(arg) = &r.argument {
                    if matches!(
                        arg,
                        Expression::ConditionalExpression(_) | Expression::LogicalExpression(_)
                    ) {
                        return Err("live_return_branch");
                    }
                    // Returned helper call passing an object literal -> `liveHelperArgs`
                    if let Expression::CallExpression(c) = arg {
                        if c.arguments
                            .iter()
                            .any(|a| matches!(a, Argument::ObjectExpression(_)))
                        {
                            return Err("live_helper_args");
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn check_props_param_uses(&self, props_sid: SymbolId) -> Result<(), &'static str> {
        let nodes = self.semantic.nodes();
        for ref_id in self.scoping.get_resolved_reference_ids(props_sid) {
            let reference = self.scoping.get_reference(*ref_id);
            let node_id = reference.node_id();
            let parent = nodes.parent_node(node_id);
            match parent.kind() {
                oxc_ast::AstKind::StaticMemberExpression(m) => {
                    // Check for `props.a.b` -> `markPropFieldReads` (except `props.children` or `.map`/`.length`/method calls)
                    let gp = nodes.parent_node(parent.id());
                    if let oxc_ast::AstKind::StaticMemberExpression(outer) = gp.kind() {
                        // In Babel `markPropFieldReads`: `props.a.b` where `a !== 'children'` and outer is NOT a CallExpression callee (`props.items.map(...)` or `props.name.slice(...)`)
                        // Wait: `props.items.length` or `props.user.name`: check if `gp` is a callee of CallExpression!
                        let ggp = nodes.parent_node(gp.id());
                        let is_callee = matches!(ggp.kind(), oxc_ast::AstKind::CallExpression(c) if c.callee.span() == outer.span);
                        if !is_callee && m.property.name.as_str() != "children" {
                            // `props.a.b` read! Notice in `gen-large.mjs` `props.items.map(...)` and `props.name.slice(...)` ARE callees!
                            // Only non-callee `props.a.b` triggers `markPropFieldReads` in DOM mode.
                            if !self.state.ssr {
                                return Err("prop_field_read");
                            }
                        }
                    }
                }
                oxc_ast::AstKind::SpreadElement(_) => {
                    // `{ ...props }` in an object literal triggers `mergesLive`!
                    // Note: JSXSpreadAttribute `{...props}` is `JSXSpreadAttribute`, NOT `SpreadElement`.
                    return Err("props_object_spread");
                }
                oxc_ast::AstKind::VariableDeclarator(_) => {
                    // `const { a } = props` or `const p = props`
                    return Err("props_body_alias");
                }
                _ => {}
            }
        }
        Ok(())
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
                // Check `useEffect` with returned cleanup in component -> `keepCleanupValues`
                if in_component {
                    if let Expression::Identifier(id) = &c.callee {
                        let name = id.name.as_str();
                        if name == "useEffect" || self.use_effect_locals.contains(name) {
                            if let Some(first) = c.arguments.first().and_then(|a| a.as_expression())
                            {
                                if callback_may_return(first) {
                                    return Err("use_effect_cleanup");
                                }
                            }
                        }
                    }
                }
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

fn count_direct_returns(stmt: &Statement<'_>, count: &mut usize) -> Result<(), &'static str> {
    match stmt {
        Statement::ReturnStatement(_) => {
            *count += 1;
        }
        Statement::BlockStatement(b) => {
            for s in &b.body {
                count_direct_returns(s, count)?;
            }
        }
        Statement::IfStatement(i) => {
            let mut inner = 0;
            count_direct_returns(&i.consequent, &mut inner)?;
            if let Some(alt) = &i.alternate {
                count_direct_returns(alt, &mut inner)?;
            }
            if inner > 0 {
                return Err("live_return_if");
            }
        }
        Statement::SwitchStatement(sw) => {
            let mut inner = 0;
            for c in &sw.cases {
                for s in &c.consequent {
                    count_direct_returns(s, &mut inner)?;
                }
            }
            if inner > 0 {
                return Err("live_return_switch");
            }
        }
        _ => {}
    }
    Ok(())
}

fn callback_may_return(expr: &Expression<'_>) -> bool {
    match expr {
        Expression::ArrowFunctionExpression(a) => match &a.body {
            ArrowFunctionBody::FunctionBody(fb) => {
                let mut c = 0;
                for s in &fb.statements {
                    if count_any_return(s, &mut c) {
                        return true;
                    }
                }
                c > 0
            }
            _ => true,
        },
        Expression::FunctionExpression(f) => {
            if let Some(body) = &f.body {
                let mut c = 0;
                for s in &body.statements {
                    if count_any_return(s, &mut c) {
                        return true;
                    }
                }
                return c > 0;
            }
            false
        }
        Expression::Identifier(_) => true, // local callback reference
        _ => false,
    }
}

fn count_any_return(stmt: &Statement<'_>, count: &mut usize) -> bool {
    match stmt {
        Statement::ReturnStatement(r) => {
            if r.argument.is_some() {
                *count += 1;
                return true;
            }
            false
        }
        Statement::BlockStatement(b) => b.body.iter().any(|s| count_any_return(s, count)),
        Statement::IfStatement(i) => {
            count_any_return(&i.consequent, count)
                || i.alternate
                    .as_ref()
                    .is_some_and(|a| count_any_return(a, count))
        }
        _ => false,
    }
}

fn is_props_member_or_ident(expr: &Expression<'_>, props_syms: &FxHashSet<SymbolId>) -> bool {
    match expr {
        Expression::Identifier(id) => {
            // Checked via name fallback only if props_syms non-empty
            let _ = (id, props_syms);
            false
        }
        Expression::StaticMemberExpression(m) => {
            matches!(&m.object, Expression::Identifier(id) if id.name.as_str() == "props" && !props_syms.is_empty())
        }
        _ => false,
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
