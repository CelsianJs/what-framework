//! Compiled SSR lowering engine matching `packages/compiler/src/babel/ssr.js`.

use oxc_ast::ast::*;
use oxc_semantic::Semantic;
use oxc_span::GetSpan;
use oxc_syntax::symbol::SymbolId;
use rustc_hash::FxHashMap;

use crate::analysis::{AnalysisResult, ControlFlowKind};
use crate::markup::*;
use crate::patch::{js_prop_key, js_string_literal, PatchSet};
use crate::reactivity::{unwrap_parens, ReactCtx};
use crate::state::{CompilerState, SsrAttrSlot};
use crate::tables::*;

pub struct SsrLowerer<'a, 'b> {
    pub source: &'a str,
    pub semantic: &'a Semantic<'a>,
    pub analysis: &'a AnalysisResult,
    pub state: &'b mut CompilerState,
    pub patches: PatchSet,
    pub ts_erasures: Vec<(u32, u32)>,
    pub row_item_symbols: Vec<SymbolId>,
}

impl<'a, 'b> SsrLowerer<'a, 'b> {
    pub fn new(
        source: &'a str,
        semantic: &'a Semantic<'a>,
        analysis: &'a AnalysisResult,
        state: &'b mut CompilerState,
        ts_erasures: Vec<(u32, u32)>,
    ) -> Self {
        Self {
            source,
            semantic,
            analysis,
            state,
            patches: PatchSet::new(),
            ts_erasures,
            row_item_symbols: Vec::new(),
        }
    }

    fn rcx(&self) -> ReactCtx<'_> {
        ReactCtx {
            scoping: self.semantic.scoping(),
            analysis: self.analysis,
            row: None,
        }
    }

    fn symbol_of(&self, id: &IdentifierReference<'_>) -> Option<SymbolId> {
        id.reference_id
            .get()
            .and_then(|rid| self.semantic.scoping().get_reference(rid).symbol_id())
    }

    fn destructured_prop_of(&self, id: &IdentifierReference<'_>) -> Option<(String, String)> {
        let sid = self.symbol_of(id)?;
        self.analysis.destructured_prop_bindings.get(&sid).cloned()
    }

    fn prop_alias_replacement(&self, id: &IdentifierReference<'_>) -> Option<String> {
        let sid = self.symbol_of(id)?;
        let info = self.analysis.prop_alias_bindings.get(&sid)?;
        let mut out = info.props_name.clone();
        for k in &info.chain {
            let valid_ident = !k.is_empty()
                && (k.as_bytes()[0].is_ascii_alphabetic() || k.starts_with('_') || k.starts_with('$'))
                && k.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'$');
            if valid_ident {
                out.push('.');
                out.push_str(k);
            } else {
                out.push('[');
                out.push_str(&js_string_literal(k));
                out.push(']');
            }
        }
        Some(out)
    }

    fn is_inside_any_jsx(&self, start: u32, end: u32) -> bool {
        self.analysis
            .jsx_spans
            .iter()
            .any(|&(js, je)| start >= js && end <= je)
    }

    pub fn lower_program(&mut self, program: &'a Program<'a>) -> Result<(), &'static str> {
        for dp in &self.analysis.destructured_params {
            self.patches.replace(
                dp.pattern_span.start,
                dp.pattern_span.end,
                dp.param_name.clone(),
            );
        }
        for &(s, e) in &self.analysis.prop_alias_removals {
            self.patches.replace(s, e, String::new());
        }
        for &(s, e) in &self.ts_erasures {
            if !self.is_inside_any_jsx(s, e)
                && !self
                    .analysis
                    .prop_alias_removals
                    .iter()
                    .any(|&(rs, re)| s >= rs && e <= re)
            {
                self.patches.replace(s, e, String::new());
            }
        }
        for stmt in &program.body {
            self.visit_stmt(stmt)?;
        }
        Ok(())
    }

    fn visit_stmt(&mut self, stmt: &'a Statement<'a>) -> Result<(), &'static str> {
        match stmt {
            Statement::FunctionDeclaration(f) => self.visit_function(f)?,
            Statement::ExportDeclaration(e) => match &e.declaration {
                Declaration::FunctionDeclaration(f) => self.visit_function(f)?,
                Declaration::VariableDeclaration(v) => self.visit_var_decl(v)?,
                Declaration::ClassDeclaration(c) => self.visit_class(c)?,
                _ => {}
            },
            Statement::ExportDefaultDeclaration(e) => match &e.declaration {
                ExportDefaultDeclarationKind::FunctionDeclaration(f) => self.visit_function(f)?,
                ExportDefaultDeclarationKind::ClassDeclaration(c) => self.visit_class(c)?,
                other => {
                    if let Some(expr) = other.as_expression() {
                        self.visit_expr(expr)?;
                    }
                }
            },
            Statement::VariableDeclaration(v) => self.visit_var_decl(v)?,
            Statement::ClassDeclaration(c) => self.visit_class(c)?,
            Statement::BlockStatement(b) => {
                for s in &b.body {
                    self.visit_stmt(s)?;
                }
            }
            Statement::ReturnStatement(r) => {
                if let Some(arg) = &r.argument {
                    self.visit_expr(arg)?;
                }
            }
            Statement::ExpressionStatement(e) => self.visit_expr(&e.expression)?,
            Statement::IfStatement(i) => {
                self.visit_expr(&i.test)?;
                self.visit_stmt(&i.consequent)?;
                if let Some(alt) = &i.alternate {
                    self.visit_stmt(alt)?;
                }
            }
            Statement::SwitchStatement(sw) => {
                self.visit_expr(&sw.discriminant)?;
                for c in &sw.cases {
                    if let Some(t) = &c.test {
                        self.visit_expr(t)?;
                    }
                    for s in &c.consequent {
                        self.visit_stmt(s)?;
                    }
                }
            }
            Statement::ForStatement(f) => {
                if let Some(init) = &f.init {
                    match init {
                        ForStatementInit::VariableDeclaration(v) => self.visit_var_decl(v)?,
                        _ => {
                            if let Some(e) = init.as_expression() {
                                self.visit_expr(e)?;
                            }
                        }
                    }
                }
                if let Some(t) = &f.test {
                    self.visit_expr(t)?;
                }
                if let Some(u) = &f.update {
                    self.visit_expr(u)?;
                }
                self.visit_stmt(&f.body)?;
            }
            Statement::ForOfStatement(f) => {
                self.visit_expr(&f.right)?;
                self.visit_stmt(&f.body)?;
            }
            Statement::ForInStatement(f) => {
                self.visit_expr(&f.right)?;
                self.visit_stmt(&f.body)?;
            }
            Statement::WhileStatement(w) => {
                self.visit_expr(&w.test)?;
                self.visit_stmt(&w.body)?;
            }
            Statement::DoWhileStatement(w) => {
                self.visit_stmt(&w.body)?;
                self.visit_expr(&w.test)?;
            }
            Statement::TryStatement(tr) => {
                for s in &tr.block.body {
                    self.visit_stmt(s)?;
                }
                if let Some(h) = &tr.handler {
                    for s in &h.body.body {
                        self.visit_stmt(s)?;
                    }
                }
                if let Some(fin) = &tr.finalizer {
                    for s in &fin.body {
                        self.visit_stmt(s)?;
                    }
                }
            }
            Statement::ThrowStatement(t) => self.visit_expr(&t.argument)?,
            _ => {}
        }
        Ok(())
    }

    fn visit_var_decl(&mut self, v: &'a VariableDeclaration<'a>) -> Result<(), &'static str> {
        if self
            .analysis
            .prop_alias_removals
            .iter()
            .any(|&(rs, _)| rs == v.span.start)
        {
            return Ok(());
        }
        for d in &v.declarations {
            if let Some(init) = &d.init {
                self.visit_expr(init)?;
            }
        }
        Ok(())
    }

    fn visit_function(&mut self, f: &'a Function<'a>) -> Result<(), &'static str> {
        if let Some(body) = &f.body {
            for s in &body.statements {
                self.visit_stmt(s)?;
            }
        }
        Ok(())
    }

    fn visit_class(&mut self, c: &'a Class<'a>) -> Result<(), &'static str> {
        for el in &c.body.body {
            match el {
                ClassElement::MethodDefinition(m) => self.visit_function(&m.value)?,
                ClassElement::PropertyDefinition(p) => {
                    if let Some(v) = &p.value {
                        self.visit_expr(v)?;
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn visit_expr(&mut self, expr: &'a Expression<'a>) -> Result<(), &'static str> {
        match expr {
            Expression::JSXElement(el) => {
                let code = self.lower_jsx_element(el, None)?;
                self.patches.replace(el.span.start, el.span.end, code);
            }
            Expression::JSXFragment(fr) => {
                let code = self.lower_jsx_fragment(fr)?;
                self.patches.replace(fr.span.start, fr.span.end, code);
            }
            Expression::Identifier(id) => {
                if let Some(repl) = self.prop_alias_replacement(id) {
                    self.patches.replace(id.span.start, id.span.end, repl);
                } else if let Some((param, key)) = self.destructured_prop_of(id) {
                    self.patches
                        .replace(id.span.start, id.span.end, format!("{param}.{key}"));
                }
            }
            Expression::ArrowFunctionExpression(a) => match &a.body {
                ArrowFunctionBody::FunctionBody(fb) => {
                    for s in &fb.statements {
                        self.visit_stmt(s)?;
                    }
                }
                other => {
                    if let Some(e) = other.as_expression() {
                        self.visit_expr(e)?;
                    }
                }
            },
            Expression::FunctionExpression(f) => self.visit_function(f)?,
            Expression::CallExpression(c) => {
                self.visit_expr(&c.callee)?;
                for a in &c.arguments {
                    match a {
                        Argument::SpreadElement(s) => self.visit_expr(&s.argument)?,
                        _ => {
                            if let Some(e) = a.as_expression() {
                                self.visit_expr(e)?;
                            }
                        }
                    }
                }
            }
            Expression::ParenthesizedExpression(p) => self.visit_expr(&p.expression)?,
            Expression::ConditionalExpression(c) => {
                self.visit_expr(&c.test)?;
                self.visit_expr(&c.consequent)?;
                self.visit_expr(&c.alternate)?;
            }
            Expression::LogicalExpression(l) => {
                self.visit_expr(&l.left)?;
                self.visit_expr(&l.right)?;
            }
            Expression::BinaryExpression(b) => {
                self.visit_expr(&b.left)?;
                self.visit_expr(&b.right)?;
            }
            Expression::UnaryExpression(u) => self.visit_expr(&u.argument)?,
            Expression::AssignmentExpression(a) => self.visit_expr(&a.right)?,
            Expression::SequenceExpression(s) => {
                for e in &s.expressions {
                    self.visit_expr(e)?;
                }
            }
            Expression::ArrayExpression(a) => {
                for el in &a.elements {
                    match el {
                        ArrayExpressionElement::SpreadElement(s) => self.visit_expr(&s.argument)?,
                        _ => {
                            if let Some(e) = el.as_expression() {
                                self.visit_expr(e)?;
                            }
                        }
                    }
                }
            }
            Expression::ObjectExpression(o) => {
                for p in &o.properties {
                    match p {
                        ObjectPropertyKind::ObjectProperty(prop) => {
                            if prop.shorthand {
                                if let Expression::Identifier(id) = &prop.value {
                                    if let Some(repl) = self.prop_alias_replacement(id) {
                                        self.patches.replace(
                                            prop.span.start,
                                            prop.span.end,
                                            format!("{}: {repl}", id.name.as_str()),
                                        );
                                        continue;
                                    }
                                    if let Some((param, key)) = self.destructured_prop_of(id) {
                                        self.patches.replace(
                                            prop.span.start,
                                            prop.span.end,
                                            format!("{}: {param}.{key}", id.name.as_str()),
                                        );
                                        continue;
                                    }
                                }
                            }
                            self.visit_expr(&prop.value)?;
                        }
                        ObjectPropertyKind::MethodProperty(m) => self.visit_function(&m.value)?,
                        ObjectPropertyKind::SpreadProperty(s) => self.visit_expr(&s.argument)?,
                    }
                }
            }
            Expression::TemplateLiteral(t) => {
                for e in &t.expressions {
                    self.visit_expr(e)?;
                }
            }
            Expression::StaticMemberExpression(m) => self.visit_expr(&m.object)?,
            Expression::ComputedMemberExpression(m) => {
                self.visit_expr(&m.object)?;
                self.visit_expr(&m.expression)?;
            }
            Expression::NewExpression(n) => {
                self.visit_expr(&n.callee)?;
                for a in &n.arguments {
                    if let Some(e) = a.as_expression() {
                        self.visit_expr(e)?;
                    }
                }
            }
            Expression::ChainExpression(c) => match &c.expression {
                ChainElement::CallExpression(call) => {
                    self.visit_expr(&call.callee)?;
                    for a in &call.arguments {
                        if let Some(e) = a.as_expression() {
                            self.visit_expr(e)?;
                        }
                    }
                }
                ChainElement::StaticMemberExpression(m) => self.visit_expr(&m.object)?,
                ChainElement::ComputedMemberExpression(m) => {
                    self.visit_expr(&m.object)?;
                    self.visit_expr(&m.expression)?;
                }
                _ => {}
            },
            Expression::AwaitExpression(a) => self.visit_expr(&a.argument)?,
            Expression::TSAsExpression(e) => self.visit_expr(&e.expression)?,
            Expression::TSSatisfiesExpression(e) => self.visit_expr(&e.expression)?,
            Expression::TSNonNullExpression(e) => self.visit_expr(&e.expression)?,
            _ => {}
        }
        Ok(())
    }

    pub fn emit_expr(&mut self, expr: &'a Expression<'a>) -> Result<String, &'static str> {
        match expr {
            Expression::JSXElement(el) => return self.lower_jsx_element(el, None),
            Expression::JSXFragment(fr) => return self.lower_jsx_fragment(fr),
            _ => {}
        }
        let span = expr.span();
        let has_ts = self
            .ts_erasures
            .iter()
            .any(|&(s, e)| s >= span.start && e <= span.end);
        if !self.analysis.span_has_jsx(span)
            && self.analysis.destructured_prop_bindings.is_empty()
            && self.analysis.prop_alias_bindings.is_empty()
            && !has_ts
        {
            return Ok(self.source[span.start as usize..span.end as usize].to_string());
        }
        let mut local = PatchSet::new();
        for &(s, e) in &self.ts_erasures {
            if s >= span.start && e <= span.end && !self.is_inside_any_jsx(s, e) {
                local.replace(s, e, String::new());
            }
        }
        self.collect_expr_patches(expr, &mut local)?;
        Ok(local.apply(&self.source[span.start as usize..span.end as usize], span.start))
    }

    fn collect_expr_patches(
        &mut self,
        expr: &'a Expression<'a>,
        patches: &mut PatchSet,
    ) -> Result<(), &'static str> {
        match expr {
            Expression::JSXElement(el) => {
                let code = self.lower_jsx_element(el, None)?;
                patches.replace(el.span.start, el.span.end, code);
            }
            Expression::JSXFragment(fr) => {
                let code = self.lower_jsx_fragment(fr)?;
                patches.replace(fr.span.start, fr.span.end, code);
            }
            Expression::Identifier(id) => {
                if let Some(repl) = self.prop_alias_replacement(id) {
                    patches.replace(id.span.start, id.span.end, repl);
                } else if let Some((param, key)) = self.destructured_prop_of(id) {
                    patches.replace(id.span.start, id.span.end, format!("{param}.{key}"));
                }
            }
            Expression::CallExpression(c) => {
                self.collect_expr_patches(&c.callee, patches)?;
                for a in &c.arguments {
                    match a {
                        Argument::SpreadElement(s) => {
                            self.collect_expr_patches(&s.argument, patches)?
                        }
                        _ => {
                            if let Some(e) = a.as_expression() {
                                self.collect_expr_patches(e, patches)?;
                            }
                        }
                    }
                }
            }
            Expression::ConditionalExpression(c) => {
                self.collect_expr_patches(&c.test, patches)?;
                self.collect_expr_patches(&c.consequent, patches)?;
                self.collect_expr_patches(&c.alternate, patches)?;
            }
            Expression::LogicalExpression(l) => {
                self.collect_expr_patches(&l.left, patches)?;
                self.collect_expr_patches(&l.right, patches)?;
            }
            Expression::BinaryExpression(b) => {
                self.collect_expr_patches(&b.left, patches)?;
                self.collect_expr_patches(&b.right, patches)?;
            }
            Expression::UnaryExpression(u) => self.collect_expr_patches(&u.argument, patches)?,
            Expression::ParenthesizedExpression(p) => {
                self.collect_expr_patches(&p.expression, patches)?
            }
            Expression::TemplateLiteral(t) => {
                for e in &t.expressions {
                    self.collect_expr_patches(e, patches)?;
                }
            }
            Expression::ArrayExpression(a) => {
                for el in &a.elements {
                    match el {
                        ArrayExpressionElement::SpreadElement(s) => {
                            self.collect_expr_patches(&s.argument, patches)?
                        }
                        _ => {
                            if let Some(e) = el.as_expression() {
                                self.collect_expr_patches(e, patches)?;
                            }
                        }
                    }
                }
            }
            Expression::ObjectExpression(o) => {
                for p in &o.properties {
                    match p {
                        ObjectPropertyKind::ObjectProperty(prop) => {
                            if prop.shorthand {
                                if let Expression::Identifier(id) = &prop.value {
                                    if let Some((param, key)) = self.destructured_prop_of(id) {
                                        patches.replace(
                                            prop.span.start,
                                            prop.span.end,
                                            format!("{}: {param}.{key}", id.name.as_str()),
                                        );
                                        continue;
                                    }
                                }
                            }
                            self.collect_expr_patches(&prop.value, patches)?;
                        }
                        ObjectPropertyKind::MethodProperty(m) => {
                            if let Some(body) = &m.value.body {
                                for s in &body.statements {
                                    self.collect_stmt_patches(s, patches)?;
                                }
                            }
                        }
                        ObjectPropertyKind::SpreadProperty(s) => {
                            self.collect_expr_patches(&s.argument, patches)?
                        }
                    }
                }
            }
            Expression::StaticMemberExpression(m) => {
                self.collect_expr_patches(&m.object, patches)?
            }
            Expression::ComputedMemberExpression(m) => {
                self.collect_expr_patches(&m.object, patches)?;
                self.collect_expr_patches(&m.expression, patches)?;
            }
            Expression::ArrowFunctionExpression(a) => match &a.body {
                ArrowFunctionBody::FunctionBody(fb) => {
                    for s in &fb.statements {
                        self.collect_stmt_patches(s, patches)?;
                    }
                }
                other => {
                    if let Some(e) = other.as_expression() {
                        self.collect_expr_patches(e, patches)?;
                    }
                }
            },
            Expression::FunctionExpression(f) => {
                if let Some(body) = &f.body {
                    for s in &body.statements {
                        self.collect_stmt_patches(s, patches)?;
                    }
                }
            }
            Expression::ChainExpression(c) => match &c.expression {
                ChainElement::CallExpression(call) => {
                    self.collect_expr_patches(&call.callee, patches)?;
                    for a in &call.arguments {
                        if let Some(e) = a.as_expression() {
                            self.collect_expr_patches(e, patches)?;
                        }
                    }
                }
                ChainElement::StaticMemberExpression(m) => {
                    self.collect_expr_patches(&m.object, patches)?
                }
                ChainElement::ComputedMemberExpression(m) => {
                    self.collect_expr_patches(&m.object, patches)?;
                    self.collect_expr_patches(&m.expression, patches)?;
                }
                _ => {}
            },
            Expression::TSAsExpression(e) => self.collect_expr_patches(&e.expression, patches)?,
            Expression::TSSatisfiesExpression(e) => {
                self.collect_expr_patches(&e.expression, patches)?
            }
            Expression::TSNonNullExpression(e) => {
                self.collect_expr_patches(&e.expression, patches)?
            }
            _ => {}
        }
        Ok(())
    }

    fn collect_stmt_patches(
        &mut self,
        stmt: &'a Statement<'a>,
        patches: &mut PatchSet,
    ) -> Result<(), &'static str> {
        match stmt {
            Statement::ExpressionStatement(e) => self.collect_expr_patches(&e.expression, patches)?,
            Statement::ReturnStatement(r) => {
                if let Some(a) = &r.argument {
                    self.collect_expr_patches(a, patches)?;
                }
            }
            Statement::VariableDeclaration(v) => {
                for d in &v.declarations {
                    if let Some(i) = &d.init {
                        self.collect_expr_patches(i, patches)?;
                    }
                }
            }
            Statement::BlockStatement(b) => {
                for s in &b.body {
                    self.collect_stmt_patches(s, patches)?;
                }
            }
            Statement::IfStatement(i) => {
                self.collect_expr_patches(&i.test, patches)?;
                self.collect_stmt_patches(&i.consequent, patches)?;
                if let Some(a) = &i.alternate {
                    self.collect_stmt_patches(a, patches)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    // =========================================================================
    // SSR Element / Component / List / Fragment Lowering
    // =========================================================================

    fn lower_jsx_element(
        &mut self,
        el: &'a JSXElement<'a>,
        parent_ns: Option<Namespace>,
    ) -> Result<String, &'static str> {
        if is_component_element(el) {
            return self.lower_ssr_component(el);
        }

        let tag = jsx_element_name_str(&el.opening_element.name).ok_or("jsx_namespaced_tag")?;
        let ns = element_namespace(parent_ns, &tag);

        let keyed_outside_list = !self.analysis.row_key_elements.contains(&el.span.start)
            && element_has_key_attr(el).is_some();

        let code = self.lower_ssr_intrinsic_root(el, &tag, ns)?;
        if keyed_outside_list {
            Ok(format!("() => {code}"))
        } else {
            Ok(code)
        }
    }

    fn needs_runtime_ssr_element(&self, el: &'a JSXElement<'a>, tag: &str, ns: Namespace) -> bool {
        if ns == Namespace::Html && tag == "option" {
            return true;
        }
        let mut has_value = false;
        let mut has_default_value = false;
        let mut has_checked = false;
        let mut has_default_checked = false;

        for item in &el.opening_element.attributes {
            match item {
                JSXAttributeItem::SpreadAttribute(_) => return true,
                JSXAttributeItem::Attribute(a) => {
                    let raw = attr_raw_name(&a.name);
                    if raw == "classList" || is_inner_html_prop(&raw) {
                        return true;
                    }
                    if (tag == "textarea" || tag == "select") && is_field_prop_name(&raw) {
                        return true;
                    }
                    match raw.as_str() {
                        "value" => has_value = true,
                        "defaultValue" => has_default_value = true,
                        "checked" => has_checked = true,
                        "defaultChecked" => has_default_checked = true,
                        _ => {}
                    }
                }
            }
        }
        tag == "input" && ((has_value && has_default_value) || (has_checked && has_default_checked))
    }

    fn lower_ssr_intrinsic_root(
        &mut self,
        el: &'a JSXElement<'a>,
        tag: &str,
        ns: Namespace,
    ) -> Result<String, &'static str> {
        self.lower_ssr_intrinsic_root_ex(el, tag, ns, false)
    }

    fn lower_ssr_intrinsic_root_ex(
        &mut self,
        el: &'a JSXElement<'a>,
        tag: &str,
        ns: Namespace,
        is_row_root: bool,
    ) -> Result<String, &'static str> {
        if self.needs_runtime_ssr_element(el, tag, ns) {
            return Err("ssr_runtime_element");
        }

        let mut parts: Vec<String> = vec![String::new()];
        let mut holes: Vec<String> = Vec::new();
        let mut slots: Vec<Option<SsrAttrSlot>> = Vec::new();
        let mut has_attr_slot = false;

        self.append_ssr_element(el, tag, ns, &mut parts, &mut holes, &mut slots, &mut has_attr_slot)?;

        if holes.is_empty() {
            let tmpl = self.state.get_or_create_ssr_static(parts.into_iter().next().unwrap());
            return Ok(tmpl);
        }

        let tmpl = if has_attr_slot {
            self.state.create_ssr_with_slots(parts, slots)
        } else {
            self.state.get_or_create_ssr_plain(parts)
        };

        let ssr_fn = if is_row_root && !ns.is_foreign() {
            self.state.helper("_$ssrRow")
        } else if ns.is_foreign() {
            self.state.helper("_$ssrForeign")
        } else {
            self.state.helper("_$ssr")
        };
        Ok(format!("{ssr_fn}({tmpl}, {})", holes.join(", ")))
    }

    #[allow(clippy::too_many_arguments)]
    fn append_ssr_element(
        &mut self,
        el: &'a JSXElement<'a>,
        tag: &str,
        ns: Namespace,
        parts: &mut Vec<String>,
        holes: &mut Vec<String>,
        slots: &mut Vec<Option<SsrAttrSlot>>,
        has_attr_slot: &mut bool,
    ) -> Result<(), &'static str> {
        if self.needs_runtime_ssr_element(el, tag, ns) {
            return Err("ssr_runtime_element");
        }
        let cur = parts.last_mut().unwrap();
        cur.push('<');
        cur.push_str(tag);

        // Deduplicate attributes keeping first position, last value (`ssr.js:420-426`)
        let mut order: Vec<String> = Vec::new();
        let mut by_name: FxHashMap<String, &'a JSXAttribute<'a>> = FxHashMap::default();
        for item in &el.opening_element.attributes {
            let JSXAttributeItem::Attribute(a) = item else {
                return Err("ssr_runtime_element");
            };
            let raw = attr_raw_name(&a.name);
            if raw == "key" || raw == "ref" || raw == "children" || is_event_attr_name(&raw) {
                continue;
            }
            let norm_key = if raw == "bind:value" {
                "value".to_string()
            } else if raw == "bind:checked" {
                "checked".to_string()
            } else {
                markup_name(&raw)
            };
            if !by_name.contains_key(&norm_key) {
                order.push(norm_key.clone());
            }
            by_name.insert(norm_key, a);
        }

        for mname in order {
            let a = by_name[&mname];
            let raw = attr_raw_name(&a.name);
            let kind = ssr_attr_kind(&mname);
            if kind == "refused" {
                continue;
            }
            if raw == "bind:value" || raw == "bind:checked" {
                let Some(JSXAttributeValue::ExpressionContainer(ec)) = &a.value else {
                    return Err("ssr_bind_non_expr");
                };
                let Some(expr) = ec.expression.as_expression() else {
                    return Err("ssr_bind_empty");
                };
                let sig = self.emit_expr(expr)?;
                holes.push(format!("{sig}()"));
                slots.push(Some(SsrAttrSlot {
                    kind,
                    attr: mname,
                    fn_idx: None,
                }));
                *has_attr_slot = true;
                parts.push(String::new());
                continue;
            }
            match &a.value {
                None => {
                    let cur = parts.last_mut().unwrap();
                    if kind == "enum" {
                        cur.push_str(&format!(" {mname}=\"true\""));
                    } else if kind != "class" {
                        cur.push_str(&format!(" {mname}"));
                    }
                }
                Some(JSXAttributeValue::StringLiteral(s)) => {
                    let raw_s = s.value.as_str().ok_or("lone_surrogate")?;
                    let decoded = decode_jsx_entities(raw_s).ok_or("unknown_jsx_entity")?;
                    let cur = parts.last_mut().unwrap();
                    cur.push_str(&format!(" {mname}=\"{}\"", escape_html(&decoded)));
                }
                Some(JSXAttributeValue::ExpressionContainer(ec)) => {
                    let Some(expr) = ec.expression.as_expression() else {
                        continue;
                    };
                    // Static literal optimization
                    match unwrap_parens(expr) {
                        Expression::NullLiteral(_) => continue,
                        Expression::BooleanLiteral(b) => {
                            let cur = parts.last_mut().unwrap();
                            if b.value {
                                if kind == "enum" {
                                    cur.push_str(&format!(" {mname}=\"true\""));
                                } else if kind != "class" {
                                    cur.push_str(&format!(" {mname}"));
                                }
                            } else if kind == "enum" {
                                cur.push_str(&format!(" {mname}=\"false\""));
                            }
                            continue;
                        }
                        Expression::StringLiteral(s) => {
                            let raw_s = s.value.as_str().ok_or("lone_surrogate")?;
                            let cur = parts.last_mut().unwrap();
                            cur.push_str(&format!(" {mname}=\"{}\"", escape_html(raw_s)));
                            continue;
                        }
                        _ => {}
                    }
                    let reactive = self.rcx().is_potentially_reactive(expr);
                    let mut val_code = self.emit_expr(expr)?;
                    if let Expression::Identifier(id) = unwrap_parens(expr) {
                        if self.rcx().is_local_signal_ident(id) {
                            val_code = format!("{val_code}()");
                        }
                    }
                    if reactive {
                        holes.push(format!("() => {val_code}"));
                    } else {
                        holes.push(val_code);
                    }
                    slots.push(Some(SsrAttrSlot {
                        kind,
                        attr: mname,
                        fn_idx: None,
                    }));
                    *has_attr_slot = true;
                    parts.push(String::new());
                }
                _ => return Err("ssr_attr_jsx"),
            }
        }

        parts.last_mut().unwrap().push('>');

        if ns == Namespace::Html && is_void_element(tag) {
            return Ok(());
        }
        if ns == Namespace::Html && is_leading_newline_element(tag) {
            parts.last_mut().unwrap().push('\n');
        }

        let enc = static_string_attr_value(el, "encoding");
        let cns = child_namespace(ns, tag, enc.as_deref());

        if ns == Namespace::Html && (is_raw_text_element(tag) || is_text_only_element(tag)) {
            self.append_ssr_raw_or_text_only(el, tag, parts, holes, slots)?;
            parts.last_mut().unwrap().push_str(&format!("</{tag}>"));
            return Ok(());
        }

        for ch in &el.children {
            self.append_ssr_child(ch, cns, parts, holes, slots, has_attr_slot)?;
        }

        parts.last_mut().unwrap().push_str(&format!("</{tag}>"));
        Ok(())
    }

    fn append_ssr_raw_or_text_only(
        &mut self,
        el: &'a JSXElement<'a>,
        tag: &str,
        parts: &mut Vec<String>,
        holes: &mut Vec<String>,
        slots: &mut Vec<Option<SsrAttrSlot>>,
    ) -> Result<(), &'static str> {
        let is_raw = is_raw_text_element(tag);
        let mut all_static = true;
        let mut static_buf = String::new();
        for ch in &el.children {
            match ch {
                JSXChild::Text(t) => {
                    let norm = normalize_jsx_text(t.value.as_str()).ok_or("unknown_jsx_entity")?;
                    static_buf.push_str(&norm);
                }
                JSXChild::ExpressionContainer(ec) => {
                    if !matches!(ec.expression, JSXExpression::EmptyExpression(_)) {
                        all_static = false;
                        break;
                    }
                }
                _ => return Err("ssr_raw_non_text"),
            }
        }
        if all_static {
            if is_raw {
                if !is_namespace_neutral_text(&static_buf) {
                    return Err("ssr_raw_hazard_text");
                }
                parts.last_mut().unwrap().push_str(&static_buf);
            } else {
                parts.last_mut().unwrap().push_str(&escape_html(&static_buf));
            }
            return Ok(());
        }
        if is_raw {
            let mut pieces = Vec::new();
            for ch in &el.children {
                match ch {
                    JSXChild::Text(t) => {
                        let norm =
                            normalize_jsx_text(t.value.as_str()).ok_or("unknown_jsx_entity")?;
                        if !norm.is_empty() {
                            pieces.push(js_string_literal(&norm));
                        }
                    }
                    JSXChild::ExpressionContainer(ec) => {
                        if let Some(e) = ec.expression.as_expression() {
                            pieces.push(self.emit_expr(e)?);
                        }
                    }
                    _ => return Err("ssr_raw_non_text"),
                }
            }
            let raw_fn = self.state.helper("_$ssrRawText");
            holes.push(format!("{raw_fn}({}, [{}])", js_string_literal(tag), pieces.join(", ")));
            slots.push(None);
            parts.push(String::new());
            Ok(())
        } else {
            Err("ssr_dynamic_text_only")
        }
    }

    fn append_ssr_child(
        &mut self,
        ch: &'a JSXChild<'a>,
        cns: Namespace,
        parts: &mut Vec<String>,
        holes: &mut Vec<String>,
        slots: &mut Vec<Option<SsrAttrSlot>>,
        has_attr_slot: &mut bool,
    ) -> Result<(), &'static str> {
        match ch {
            JSXChild::Text(t) => {
                let norm = normalize_jsx_text(t.value.as_str()).ok_or("unknown_jsx_entity")?;
                if !norm.is_empty() {
                    parts.last_mut().unwrap().push_str(&escape_html(&norm));
                }
            }
            JSXChild::Fragment(fr) => {
                for c in &fr.children {
                    self.append_ssr_child(c, cns, parts, holes, slots, has_attr_slot)?;
                }
            }
            JSXChild::Element(child_el) => {
                if is_component_element(child_el) {
                    let comp = self.lower_ssr_component(child_el)?;
                    holes.push(comp);
                    slots.push(None);
                    parts.push(String::new());
                } else if element_has_key_attr(child_el).is_some()
                    && !self.analysis.row_key_elements.contains(&child_el.span.start)
                {
                    let inner = self.lower_jsx_element(child_el, Some(cns))?;
                    holes.push(inner);
                    slots.push(None);
                    parts.push(String::new());
                } else {
                    let ctag = jsx_element_name_str(&child_el.opening_element.name)
                        .ok_or("jsx_namespaced_tag")?;
                    let child_ns = element_namespace(Some(cns), &ctag);
                    self.append_ssr_element(
                        child_el,
                        &ctag,
                        child_ns,
                        parts,
                        holes,
                        slots,
                        has_attr_slot,
                    )?;
                }
            }
            JSXChild::ExpressionContainer(ec) => {
                if let Some(expr) = ec.expression.as_expression() {
                    let hole = self.lower_ssr_expr_child(expr, false)?;
                    holes.push(hole);
                    slots.push(None);
                    parts.push(String::new());
                }
            }
            JSXChild::Spread(_) => return Err("jsx_spread_child"),
        }
        Ok(())
    }

    fn is_row_item_member(&self, expr: &Expression<'_>) -> bool {
        if self.row_item_symbols.is_empty() {
            return false;
        }
        let mut cur = unwrap_parens(expr);
        let mut depth = 0usize;
        loop {
            match cur {
                Expression::StaticMemberExpression(m) => {
                    depth += 1;
                    cur = unwrap_parens(&m.object);
                }
                Expression::Identifier(id) => {
                    return depth > 0
                        && self
                            .symbol_of(id)
                            .is_some_and(|sid| self.row_item_symbols.contains(&sid));
                }
                _ => return false,
            }
        }
    }

    fn lower_ssr_expr_child(
        &mut self,
        expr: &'a Expression<'a>,
        in_array: bool,
    ) -> Result<String, &'static str> {
        // Check `.map()` -> `_$ssrList(...)`
        if let Some(list_code) = self.try_lower_ssr_map(expr, in_array)? {
            return Ok(list_code);
        }
        // Placed direct prop `{props.title}` or `{title}` in SSR -> `_$ssrText(props.title)` (exact parity with client `_$place`)
        if let Some((param, key)) = self.rcx().extract_placed_prop(expr) {
            if !in_array {
                let ssr_text = self.state.helper("_$ssrText");
                return Ok(format!("{ssr_text}({param}.{key})"));
            }
            return Ok(format!("{param}.{key}"));
        }
        // Keyed row item direct field `{item.text}` -> `_$ssrText(item.text)` (exact parity with client `_$field`)
        if self.is_row_item_member(expr) {
            let code = self.emit_expr(expr)?;
            if !in_array {
                let ssr_text = self.state.helper("_$ssrText");
                return Ok(format!("{ssr_text}({code})"));
            }
            return Ok(code);
        }
        let reactive = self.rcx().is_potentially_reactive(expr);
        let code = self.emit_expr(expr)?;
        if reactive {
            Ok(format!("() => {code}"))
        } else if !in_array && self.rcx().is_plain_read(expr) {
            let ssr_text = self.state.helper("_$ssrText");
            Ok(format!("{ssr_text}({code})"))
        } else {
            Ok(code)
        }
    }

    fn try_lower_ssr_map(
        &mut self,
        expr: &'a Expression<'a>,
        in_array: bool,
    ) -> Result<Option<String>, &'static str> {
        let inner = unwrap_parens(expr);
        // Check `.map()` wrapped in 0-arg expression arrow `() => items().map(...)`
        if let Expression::ArrowFunctionExpression(outer) = inner {
            if outer.params.items.is_empty() && outer.params.rest.is_none() && !outer.r#async {
                if let Some(be) = outer.body.as_expression() {
                    return self.try_lower_ssr_map(be, in_array);
                }
            }
            return Ok(None);
        }
        let (obj_expr, cb_expr, map_span_start, optional_chain) = match inner {
            Expression::CallExpression(call) => {
                let Expression::StaticMemberExpression(m) = &call.callee else {
                    return Ok(None);
                };
                if m.property.name.as_str() != "map" || call.arguments.len() != 1 {
                    return Ok(None);
                }
                let Some(cb) = call.arguments[0].as_expression() else {
                    return Ok(None);
                };
                (&m.object, cb, call.span.start, false)
            }
            Expression::ChainExpression(ch) => {
                let ChainElement::CallExpression(call) = &ch.expression else {
                    return Ok(None);
                };
                let Expression::StaticMemberExpression(m) = &call.callee else {
                    return Ok(None);
                };
                if m.property.name.as_str() != "map" || call.arguments.len() != 1 {
                    return Ok(None);
                }
                let Some(cb) = call.arguments[0].as_expression() else {
                    return Ok(None);
                };
                (&m.object, cb, ch.span.start, true)
            }
            _ => return Ok(None),
        };

        let Expression::ArrowFunctionExpression(arrow) = unwrap_parens(cb_expr) else {
            return Ok(None);
        };
        if arrow.r#async {
            return Ok(None);
        }
        let Some(body_expr) = arrow.body.as_expression() else {
            return Ok(None);
        };
        let Some(row_el) = crate::analysis::unwrap_paren_jsx_el(body_expr) else {
            return Ok(None);
        };
        let keyed = element_has_key_attr(row_el);
        let reactive = self.rcx().is_potentially_reactive(obj_expr);
        let as_array = reactive || in_array || keyed.is_some();

        let src_code = self.emit_expr(obj_expr)?;
        let src_val = if optional_chain {
            format!("{src_code} ?? []")
        } else {
            src_code
        };

        // Lower row callback directly using `_$ssrRow` for intrinsic rows
        let first_param_id = arrow.params.items.first().and_then(|p| match &p.pattern {
            BindingPattern::BindingIdentifier(id) => Some(id),
            _ => None,
        });
        let pushed_sym = first_param_id.and_then(|id| id.symbol_id.get());
        if let Some(sid) = pushed_sym {
            self.row_item_symbols.push(sid);
        }
        let row_body_code = if !is_component_element(row_el) {
            let rtag = jsx_element_name_str(&row_el.opening_element.name).ok_or("jsx_namespaced_tag")?;
            let rns = element_namespace(None, &rtag);
            self.lower_ssr_intrinsic_root_ex(row_el, &rtag, rns, true)?
        } else {
            self.lower_ssr_component(row_el)?
        };
        if pushed_sym.is_some() {
            self.row_item_symbols.pop();
        }
        let params_str = &self.source[arrow.params.span.start as usize..arrow.params.span.end as usize];
        let cb_code = format!("{params_str} => {row_body_code}");

        let ssr_list = self.state.helper("_$ssrList");
        let list_call = if let Some(ka) = keyed {
            let Some(item_id) = first_param_id else {
                return Err("ssr_map_destructured");
            };
            let item_name = item_id.name.as_str();
            let key_body = match &ka.value {
                Some(JSXAttributeValue::ExpressionContainer(ec)) => {
                    let Some(e) = ec.expression.as_expression() else {
                        return Err("ssr_empty_key");
                    };
                    self.emit_expr(e)?
                }
                Some(JSXAttributeValue::StringLiteral(s)) => {
                    let raw_s = s.value.as_str().ok_or("lone_surrogate")?;
                    let d = decode_jsx_entities(raw_s).ok_or("unknown_jsx_entity")?;
                    js_string_literal(&d)
                }
                _ => return Err("ssr_invalid_key"),
            };
            let key_fn = format!("{item_name} => {key_body}");
            format!("{ssr_list}({src_val}, {cb_code}, {as_array}, {key_fn}, {map_span_start})")
        } else {
            format!("{ssr_list}({src_val}, {cb_code}, {as_array})")
        };

        if reactive || keyed.is_some() {
            Ok(Some(format!("() => {list_call}")))
        } else {
            Ok(Some(list_call))
        }
    }

    fn lower_ssr_component(&mut self, el: &'a JSXElement<'a>) -> Result<String, &'static str> {
        let comp_name =
            jsx_element_name_str(&el.opening_element.name).ok_or("jsx_namespaced_tag")?;

        if let Some(cf) = self.analysis.control_flow_kind(&comp_name) {
            match cf {
                ControlFlowKind::Show => return self.lower_ssr_show(el),
                ControlFlowKind::For => return self.lower_ssr_for(el),
                ControlFlowKind::Switch => return Err("ssr_switch"),
                ControlFlowKind::Match => return Err("bare_match"),
            }
        }
        if el.opening_element.attributes.iter().any(|item| {
            matches!(item, JSXAttributeItem::Attribute(a) if attr_raw_name(&a.name).starts_with("client:"))
        }) {
            return Err("ssr_island");
        }

        let has_spread = el
            .opening_element
            .attributes
            .iter()
            .any(|a| matches!(a, JSXAttributeItem::SpreadAttribute(_)));
        let props_code = self.lower_ssr_component_props(el)?;
        let children = self.lower_ssr_children_array(&el.children)?;
        let site = el.span.start;

        let keyed = !self.analysis.row_key_elements.contains(&el.span.start)
            && element_has_key_attr(el).is_some();

        let call = if children.is_empty() && !has_spread {
            let leaf = self.state.helper("_$ssrLeaf");
            format!("{leaf}({comp_name}, {props_code}, {site})")
        } else {
            let comp = self.state.helper("_$ssrComponent");
            format!(
                "{comp}({comp_name}, {props_code}, [{}], {site})",
                children.join(", ")
            )
        };
        if keyed {
            Ok(format!("() => {call}"))
        } else {
            Ok(call)
        }
    }

    fn lower_ssr_component_props(&mut self, el: &'a JSXElement<'a>) -> Result<String, &'static str> {
        let attrs = &el.opening_element.attributes;
        if attrs.is_empty() {
            return Ok("null".to_string());
        }
        let mut entries = Vec::new();
        for item in attrs {
            match item {
                JSXAttributeItem::SpreadAttribute(sp) => {
                    let code = self.emit_expr(&sp.argument)?;
                    entries.push(format!("...{code}"));
                }
                JSXAttributeItem::Attribute(a) => {
                    let raw = attr_raw_name(&a.name);
                    if raw == "key" {
                        continue;
                    }
                    if raw.starts_with("bind:") || raw.contains('|') {
                        return Err("ssr_comp_bind_or_mod");
                    }
                    let key_str = js_prop_key(&raw);
                    match &a.value {
                        None => entries.push(format!("{key_str}: true")),
                        Some(JSXAttributeValue::StringLiteral(s)) => {
                            let raw_s = s.value.as_str().ok_or("lone_surrogate")?;
                            let d = decode_jsx_entities(raw_s)
                                .ok_or("unknown_jsx_entity")?;
                            entries.push(format!("{key_str}: {}", js_string_literal(&d)));
                        }
                        Some(JSXAttributeValue::Element(ce)) => {
                            let c = self.lower_jsx_element(ce, None)?;
                            entries.push(format!("{key_str}: {c}"));
                        }
                        Some(JSXAttributeValue::Fragment(fr)) => {
                            let c = self.lower_jsx_fragment(fr)?;
                            entries.push(format!("{key_str}: {c}"));
                        }
                        Some(JSXAttributeValue::ExpressionContainer(ec)) => {
                            if let Some(expr) = ec.expression.as_expression() {
                                let code = self.emit_expr(expr)?;
                                entries.push(format!("{key_str}: {code}"));
                            }
                        }
                    }
                }
            }
        }
        if entries.is_empty() {
            Ok("null".to_string())
        } else {
            Ok(format!("{{ {} }}", entries.join(", ")))
        }
    }

    fn lower_ssr_children_array(
        &mut self,
        children: &'a [JSXChild<'a>],
    ) -> Result<Vec<String>, &'static str> {
        let mut items = Vec::new();
        for ch in children {
            match ch {
                JSXChild::Text(t) => {
                    let norm = normalize_jsx_text(t.value.as_str()).ok_or("unknown_jsx_entity")?;
                    if !norm.is_empty() {
                        items.push(js_string_literal(&norm));
                    }
                }
                JSXChild::Element(ce) => {
                    items.push(self.lower_jsx_element(ce, None)?);
                }
                JSXChild::Fragment(fr) => {
                    items.push(self.lower_jsx_fragment(fr)?);
                }
                JSXChild::ExpressionContainer(ec) => {
                    if let Some(e) = ec.expression.as_expression() {
                        items.push(self.lower_ssr_expr_child(e, true)?);
                    }
                }
                JSXChild::Spread(_) => return Err("jsx_spread_child"),
            }
        }
        Ok(items)
    }

    fn lower_jsx_fragment(&mut self, fr: &'a JSXFragment<'a>) -> Result<String, &'static str> {
        let items = self.lower_ssr_children_array(&fr.children)?;
        let frag_fn = self.state.helper("_$ssrFragment");
        Ok(format!("{frag_fn}([{}])", items.join(", ")))
    }

    fn lower_ssr_show(&mut self, el: &'a JSXElement<'a>) -> Result<String, &'static str> {
        let mut when_expr: Option<&'a Expression<'a>> = None;
        let mut fallback_val: Option<&'a JSXAttributeValue<'a>> = None;
        for item in &el.opening_element.attributes {
            match item {
                JSXAttributeItem::SpreadAttribute(_) => return Err("ssr_show_spread"),
                JSXAttributeItem::Attribute(a) => match attr_raw_name(&a.name).as_str() {
                    "when" => {
                        if let Some(JSXAttributeValue::ExpressionContainer(ec)) = &a.value {
                            when_expr = ec.expression.as_expression();
                        } else {
                            return Err("ssr_show_when");
                        }
                    }
                    "fallback" => fallback_val = a.value.as_ref(),
                    "key" => {}
                    _ => return Err("ssr_show_attr"),
                },
            }
        }
        let Some(when) = when_expr else {
            return Err("ssr_show_missing_when");
        };
        let cond = self.emit_expr(when)?;
        let children = self.lower_ssr_children_array(&el.children)?;
        let content = if children.is_empty() {
            "null".to_string()
        } else if children.len() == 1 {
            children.into_iter().next().unwrap()
        } else {
            let frag = self.state.helper("_$ssrFragment");
            format!("{frag}([{}])", children.join(", "))
        };
        let alt = match fallback_val {
            None => "null".to_string(),
            Some(JSXAttributeValue::StringLiteral(s)) => {
                let raw_s = s.value.as_str().ok_or("lone_surrogate")?;
                let d = decode_jsx_entities(raw_s).ok_or("unknown_jsx_entity")?;
                js_string_literal(&d)
            }
            Some(JSXAttributeValue::Element(fe)) => self.lower_jsx_element(fe, None)?,
            Some(JSXAttributeValue::Fragment(fr)) => self.lower_jsx_fragment(fr)?,
            Some(JSXAttributeValue::ExpressionContainer(ec)) => {
                if let Some(e) = ec.expression.as_expression() {
                    self.emit_expr(e)?
                } else {
                    "null".to_string()
                }
            }
        };
        let v = self.state.unique_name("_v$");
        Ok(format!("() => {{ const {v} = {cond}; return {v} ? {content} : {alt}; }}"))
    }

    fn lower_ssr_for(&mut self, el: &'a JSXElement<'a>) -> Result<String, &'static str> {
        let mut each_expr: Option<&'a Expression<'a>> = None;
        let mut key_expr: Option<&'a Expression<'a>> = None;
        let mut fallback_val: Option<&'a JSXAttributeValue<'a>> = None;
        for item in &el.opening_element.attributes {
            match item {
                JSXAttributeItem::SpreadAttribute(_) => return Err("ssr_for_spread"),
                JSXAttributeItem::Attribute(a) => match attr_raw_name(&a.name).as_str() {
                    "each" => {
                        if let Some(JSXAttributeValue::ExpressionContainer(ec)) = &a.value {
                            each_expr = ec.expression.as_expression();
                        }
                    }
                    "key" => {
                        if let Some(JSXAttributeValue::ExpressionContainer(ec)) = &a.value {
                            key_expr = ec.expression.as_expression();
                        }
                    }
                    "fallback" => fallback_val = a.value.as_ref(),
                    _ => return Err("ssr_for_attr"),
                },
            }
        }
        let Some(each) = each_expr else {
            return Err("ssr_for_missing_each");
        };
        let non_empty: Vec<&JSXChild<'a>> = el
            .children
            .iter()
            .filter(|c| match c {
                JSXChild::Text(t) => normalize_jsx_text(t.value.as_str()).is_some_and(|s| !s.is_empty()),
                JSXChild::ExpressionContainer(ec) => !matches!(ec.expression, JSXExpression::EmptyExpression(_)),
                _ => true,
            })
            .collect();
        if non_empty.len() != 1 {
            return Err("ssr_for_children");
        }
        let JSXChild::ExpressionContainer(ec) = non_empty[0] else {
            return Err("ssr_for_child");
        };
        let Some(fn_expr) = ec.expression.as_expression() else {
            return Err("ssr_for_child_empty");
        };
        let each_code = self.emit_expr(each)?;
        let fn_code = self.emit_expr(fn_expr)?;
        let key_code = match key_expr {
            Some(k) => self.emit_expr(k)?,
            None => "false".to_string(),
        };
        let fb_code = match fallback_val {
            None => "null".to_string(),
            Some(JSXAttributeValue::Element(fe)) => self.lower_jsx_element(fe, None)?,
            Some(JSXAttributeValue::ExpressionContainer(ec)) => {
                if let Some(e) = ec.expression.as_expression() {
                    self.emit_expr(e)?
                } else {
                    "null".to_string()
                }
            }
            Some(JSXAttributeValue::StringLiteral(s)) => {
                let raw_s = s.value.as_str().ok_or("lone_surrogate")?;
                let d = decode_jsx_entities(raw_s).ok_or("unknown_jsx_entity")?;
                js_string_literal(&d)
            }
            _ => return Err("ssr_for_fallback"),
        };
        let ssr_for = self.state.helper("_$ssrFor");
        Ok(format!(
            "{ssr_for}({each_code}, {fn_code}, {key_code}, {fb_code}, {})",
            el.span.start
        ))
    }
}

fn ssr_attr_kind(attr_name: &str) -> &'static str {
    if is_refused_attr(attr_name) {
        "refused"
    } else if attr_name == "class" {
        "class"
    } else if attr_name == "style" {
        "style"
    } else if is_enumerated_attr(attr_name) {
        "enum"
    } else if is_url_attr(attr_name) {
        "url"
    } else {
        "plain"
    }
}
