//! Complete DOM & Hydratable DOM lowering engine matching `packages/compiler/src/babel/dom.js`.

use oxc_ast::ast::*;
use oxc_semantic::Semantic;
use oxc_span::{GetSpan, Span};
use oxc_syntax::symbol::SymbolId;
use rustc_hash::FxHashMap;

use crate::analysis::{AnalysisResult, ControlFlowKind};
use crate::markup::*;
use crate::patch::{js_prop_key, js_string_literal, PatchSet};
use crate::reactivity::{expr_yields_jsx, match_auto_selector, unwrap_parens, ReactCtx, RowContext};
use crate::state::CompilerState;
use crate::tables::*;
use crate::AutoSelectorRecord;

pub struct DomLowerer<'a, 'b> {
    pub source: &'a str,
    pub semantic: &'a Semantic<'a>,
    pub analysis: &'a AnalysisResult,
    pub state: &'b mut CompilerState,
    pub patches: PatchSet,
    /// Active keyed `.map()` row stack for `item` -> `_$item(_item$0, "prop")` rewriting.
    pub row_stack: Vec<RowContext>,
    /// Hoisted auto-selector declarations for the current JSX root (`const _sel$0 = ...;`).
    pub selector_decls: Vec<String>,
    /// Deduplication map `(source_ident_name, outer_depth)` -> selector var name.
    pub selector_ids: FxHashMap<String, String>,
    /// Byte spans to strip for TypeScript annotations (sorted).
    pub ts_erasures: Vec<(u32, u32)>,
}

impl<'a, 'b> DomLowerer<'a, 'b> {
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
            row_stack: Vec::new(),
            selector_decls: Vec::new(),
            selector_ids: FxHashMap::default(),
            ts_erasures,
        }
    }

    fn rcx(&self) -> ReactCtx<'_> {
        ReactCtx {
            scoping: self.semantic.scoping(),
            analysis: self.analysis,
            row: self.row_stack.last(),
        }
    }

    pub fn lower_program(&mut self, program: &'a Program<'a>) -> Result<(), &'static str> {
        // Apply simple flat destructured component parameter rewrites `({ a, b })` -> `(_props$0)`
        for dp in &self.analysis.destructured_params {
            self.patches
                .replace(dp.pattern_span.start, dp.pattern_span.end, dp.param_name.clone());
        }
        // Remove inlined `const id = props.a.b;` declarations (`inlinePropAliases`)
        for &(s, e) in &self.analysis.prop_alias_removals {
            self.patches.replace(s, e, String::new());
        }
        // Apply top-level TS erasures outside JSX spans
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
            self.visit_stmt(stmt, true)?;
        }
        Ok(())
    }

    fn is_inside_any_jsx(&self, start: u32, end: u32) -> bool {
        self.analysis
            .jsx_spans
            .iter()
            .any(|&(js, je)| start >= js && end <= je)
    }

    fn visit_stmt(&mut self, stmt: &'a Statement<'a>, in_stmt_list: bool) -> Result<(), &'static str> {
        match stmt {
            Statement::FunctionDeclaration(f) => self.visit_function(f)?,
            Statement::ExportDeclaration(e) => match &e.declaration {
                Declaration::FunctionDeclaration(f) => self.visit_function(f)?,
                Declaration::VariableDeclaration(v) => {
                    self.visit_var_decl(v, stmt.span().start, in_stmt_list)?
                }
                Declaration::ClassDeclaration(c) => self.visit_class(c)?,
                _ => {}
            },
            Statement::ExportDefaultDeclaration(e) => match &e.declaration {
                ExportDefaultDeclarationKind::FunctionDeclaration(f) => self.visit_function(f)?,
                ExportDefaultDeclarationKind::ClassDeclaration(c) => self.visit_class(c)?,
                other => {
                    if let Some(expr) = other.as_expression() {
                        self.visit_expr(expr, Some(stmt.span().start), in_stmt_list, false, false)?;
                    }
                }
            },
            Statement::VariableDeclaration(v) => {
                self.visit_var_decl(v, stmt.span().start, in_stmt_list)?
            }
            Statement::ClassDeclaration(c) => self.visit_class(c)?,
            Statement::BlockStatement(b) => {
                for s in &b.body {
                    self.visit_stmt(s, true)?;
                }
            }
            Statement::ReturnStatement(r) => {
                if let Some(arg) = &r.argument {
                    self.visit_expr(arg, Some(stmt.span().start), in_stmt_list, true, false)?;
                }
            }
            Statement::ExpressionStatement(e) => {
                self.visit_expr(&e.expression, Some(stmt.span().start), in_stmt_list, false, false)?;
            }
            Statement::IfStatement(i) => {
                self.visit_expr(&i.test, Some(stmt.span().start), in_stmt_list, false, false)?;
                self.visit_stmt(&i.consequent, false)?;
                if let Some(alt) = &i.alternate {
                    self.visit_stmt(alt, false)?;
                }
            }
            Statement::SwitchStatement(sw) => {
                self.visit_expr(&sw.discriminant, None, false, false, false)?;
                for c in &sw.cases {
                    if let Some(t) = &c.test {
                        self.visit_expr(t, None, false, false, false)?;
                    }
                    for s in &c.consequent {
                        self.visit_stmt(s, true)?;
                    }
                }
            }
            Statement::ForStatement(f) => {
                if let Some(init) = &f.init {
                    match init {
                        ForStatementInit::VariableDeclaration(v) => {
                            self.visit_var_decl(v, v.span.start, false)?;
                        }
                        _ => {
                            if let Some(e) = init.as_expression() {
                                self.visit_expr(e, None, false, false, false)?;
                            }
                        }
                    }
                }
                if let Some(t) = &f.test {
                    self.visit_expr(t, None, false, false, false)?;
                }
                if let Some(u) = &f.update {
                    self.visit_expr(u, None, false, false, false)?;
                }
                self.visit_stmt(&f.body, false)?;
            }
            Statement::ForOfStatement(f) => {
                self.visit_expr(&f.right, None, false, false, false)?;
                self.visit_stmt(&f.body, false)?;
            }
            Statement::ForInStatement(f) => {
                self.visit_expr(&f.right, None, false, false, false)?;
                self.visit_stmt(&f.body, false)?;
            }
            Statement::WhileStatement(w) => {
                self.visit_expr(&w.test, None, false, false, false)?;
                self.visit_stmt(&w.body, false)?;
            }
            Statement::DoWhileStatement(w) => {
                self.visit_stmt(&w.body, false)?;
                self.visit_expr(&w.test, None, false, false, false)?;
            }
            Statement::TryStatement(tr) => {
                for s in &tr.block.body {
                    self.visit_stmt(s, true)?;
                }
                if let Some(h) = &tr.handler {
                    for s in &h.body.body {
                        self.visit_stmt(s, true)?;
                    }
                }
                if let Some(fin) = &tr.finalizer {
                    for s in &fin.body {
                        self.visit_stmt(s, true)?;
                    }
                }
            }
            Statement::ThrowStatement(t) => self.visit_expr(&t.argument, None, false, false, false)?,
            _ => {}
        }
        Ok(())
    }

    fn visit_var_decl(
        &mut self,
        v: &'a VariableDeclaration<'a>,
        stmt_start: u32,
        in_stmt_list: bool,
    ) -> Result<(), &'static str> {
        if self
            .analysis
            .prop_alias_removals
            .iter()
            .any(|&(rs, _)| rs == v.span.start)
        {
            return Ok(());
        }
        let single = v.declarations.len() == 1;
        for d in &v.declarations {
            if let Some(init) = &d.init {
                self.visit_expr(
                    init,
                    if single && in_stmt_list {
                        Some(stmt_start)
                    } else {
                        None
                    },
                    single && in_stmt_list,
                    false,
                    false,
                )?;
            }
        }
        Ok(())
    }

    fn visit_function(&mut self, f: &'a Function<'a>) -> Result<(), &'static str> {
        if let Some(body) = &f.body {
            for s in &body.statements {
                self.visit_stmt(s, true)?;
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
                        self.visit_expr(v, None, false, false, false)?;
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    /// Visits an expression outside lowered JSX, rewriting any destructured prop identifiers
    /// and lowering root `JSXElement` / `JSXFragment` nodes in place.
    fn visit_expr(
        &mut self,
        expr: &'a Expression<'a>,
        hoist_stmt_start: Option<u32>,
        in_stmt_list: bool,
        in_place_ctx: bool,
        in_hydrate_call_first_arg: bool,
    ) -> Result<(), &'static str> {
        match expr {
            Expression::JSXElement(el) => {
                let mut setup = Vec::new();
                let saved_sel = std::mem::take(&mut self.selector_decls);
                let saved_sel_ids = std::mem::take(&mut self.selector_ids);
                let is_in_place = in_place_ctx || in_hydrate_call_first_arg;
                let result_expr = self.lower_jsx_element(
                    el,
                    None,
                    &mut setup,
                    in_hydrate_call_first_arg,
                    is_in_place,
                )?;
                let sel_decls = std::mem::replace(&mut self.selector_decls, saved_sel);
                self.selector_ids = saved_sel_ids;
                let mut all_setup = sel_decls;
                all_setup.extend(setup);

                if all_setup.is_empty() {
                    if self.state.hydratable && !is_in_place && self.expr_claims_dom(&result_expr) {
                        let outside = self.state.helper("_$outside");
                        self.patches.replace(
                            el.span.start,
                            el.span.end,
                            format!("{outside}(() => {result_expr})"),
                        );
                    } else {
                        self.patches.replace(el.span.start, el.span.end, result_expr);
                    }
                } else if let Some(stmt_pos) = hoist_stmt_start {
                    if !self.state.hydratable || is_in_place {
                        let mut hoist_str = String::new();
                        for s in &all_setup {
                            hoist_str.push_str(s);
                            hoist_str.push('\n');
                        }
                        self.patches.insert(stmt_pos, hoist_str);
                        self.patches.replace(el.span.start, el.span.end, result_expr);
                    } else {
                        let outside = self.state.helper("_$outside");
                        let body = format_block_return(&all_setup, &result_expr);
                        self.patches.replace(
                            el.span.start,
                            el.span.end,
                            format!("{outside}(() => {body})"),
                        );
                    }
                } else {
                    let body = format_block_return(&all_setup, &result_expr);
                    if self.state.hydratable && !is_in_place {
                        let outside = self.state.helper("_$outside");
                        self.patches.replace(
                            el.span.start,
                            el.span.end,
                            format!("{outside}(() => {body})"),
                        );
                    } else {
                        self.patches
                            .replace(el.span.start, el.span.end, format!("(() => {body})()"));
                    }
                }
            }
            Expression::JSXFragment(fr) => {
                let mut setup = Vec::new();
                let saved_sel = std::mem::take(&mut self.selector_decls);
                let saved_sel_ids = std::mem::take(&mut self.selector_ids);
                let is_in_place = in_place_ctx;
                let result_expr = self.lower_jsx_fragment(fr, &mut setup)?;
                let sel_decls = std::mem::replace(&mut self.selector_decls, saved_sel);
                self.selector_ids = saved_sel_ids;
                let mut all_setup = sel_decls;
                all_setup.extend(setup);

                if all_setup.is_empty() {
                    if self.state.hydratable && !is_in_place && self.expr_claims_dom(&result_expr) {
                        let outside = self.state.helper("_$outside");
                        self.patches.replace(
                            fr.span.start,
                            fr.span.end,
                            format!("{outside}(() => {result_expr})"),
                        );
                    } else {
                        self.patches.replace(fr.span.start, fr.span.end, result_expr);
                    }
                } else if let Some(stmt_pos) = hoist_stmt_start {
                    if !self.state.hydratable || is_in_place {
                        let mut hoist_str = String::new();
                        for s in &all_setup {
                            hoist_str.push_str(s);
                            hoist_str.push('\n');
                        }
                        self.patches.insert(stmt_pos, hoist_str);
                        self.patches.replace(fr.span.start, fr.span.end, result_expr);
                    } else {
                        let outside = self.state.helper("_$outside");
                        let body = format_block_return(&all_setup, &result_expr);
                        self.patches.replace(
                            fr.span.start,
                            fr.span.end,
                            format!("{outside}(() => {body})"),
                        );
                    }
                } else {
                    let body = format_block_return(&all_setup, &result_expr);
                    if self.state.hydratable && !is_in_place {
                        let outside = self.state.helper("_$outside");
                        self.patches.replace(
                            fr.span.start,
                            fr.span.end,
                            format!("{outside}(() => {body})"),
                        );
                    } else {
                        self.patches
                            .replace(fr.span.start, fr.span.end, format!("(() => {body})()"));
                    }
                }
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
                        self.visit_stmt(s, true)?;
                    }
                }
                other => {
                    if let Some(expr) = other.as_expression() {
                        match unwrap_parens(expr) {
                            Expression::JSXElement(el) => {
                                let mut setup = Vec::new();
                                let saved_sel = std::mem::take(&mut self.selector_decls);
                                let saved_sel_ids = std::mem::take(&mut self.selector_ids);
                                let result_expr =
                                    self.lower_jsx_element(el, None, &mut setup, false, true)?;
                                let sel_decls =
                                    std::mem::replace(&mut self.selector_decls, saved_sel);
                                self.selector_ids = saved_sel_ids;
                                let mut all_setup = sel_decls;
                                all_setup.extend(setup);
                                if all_setup.is_empty() {
                                    self.patches.replace(
                                        expr.span().start,
                                        expr.span().end,
                                        result_expr,
                                    );
                                } else {
                                    let body = format_block_return(&all_setup, &result_expr);
                                    self.patches.replace(expr.span().start, expr.span().end, body);
                                }
                            }
                            Expression::JSXFragment(fr) => {
                                let mut setup = Vec::new();
                                let saved_sel = std::mem::take(&mut self.selector_decls);
                                let saved_sel_ids = std::mem::take(&mut self.selector_ids);
                                let result_expr = self.lower_jsx_fragment(fr, &mut setup)?;
                                let sel_decls =
                                    std::mem::replace(&mut self.selector_decls, saved_sel);
                                self.selector_ids = saved_sel_ids;
                                let mut all_setup = sel_decls;
                                all_setup.extend(setup);
                                if all_setup.is_empty() {
                                    self.patches.replace(
                                        expr.span().start,
                                        expr.span().end,
                                        result_expr,
                                    );
                                } else {
                                    let body = format_block_return(&all_setup, &result_expr);
                                    self.patches.replace(expr.span().start, expr.span().end, body);
                                }
                            }
                            _ => {
                                self.visit_expr(expr, None, false, true, false)?;
                            }
                        }
                    }
                }
            },
            Expression::FunctionExpression(f) => self.visit_function(f)?,
            Expression::CallExpression(c) => {
                let is_hydrate_call = matches!(&c.callee, Expression::Identifier(id) if id.name.as_str() == "hydrate");
                self.visit_expr(&c.callee, None, false, false, false)?;
                for (i, arg) in c.arguments.iter().enumerate() {
                    match arg {
                        Argument::SpreadElement(s) => {
                            self.visit_expr(&s.argument, None, false, false, false)?
                        }
                        _ => {
                            if let Some(e) = arg.as_expression() {
                                self.visit_expr(
                                    e,
                                    if i == 0 && hoist_stmt_start.is_some() && !is_hydrate_call {
                                        hoist_stmt_start
                                    } else {
                                        None
                                    },
                                    false,
                                    false,
                                    i == 0 && is_hydrate_call,
                                )?;
                            }
                        }
                    }
                }
            }
            Expression::ParenthesizedExpression(p) => {
                self.visit_expr(
                    &p.expression,
                    hoist_stmt_start,
                    in_stmt_list,
                    in_place_ctx,
                    in_hydrate_call_first_arg,
                )?;
            }
            Expression::ConditionalExpression(c) => {
                self.visit_expr(&c.test, None, false, false, false)?;
                self.visit_expr(&c.consequent, None, false, false, false)?;
                self.visit_expr(&c.alternate, None, false, false, false)?;
            }
            Expression::LogicalExpression(l) => {
                self.visit_expr(&l.left, None, false, false, false)?;
                self.visit_expr(&l.right, None, false, false, false)?;
            }
            Expression::BinaryExpression(b) => {
                self.visit_expr(&b.left, None, false, false, false)?;
                self.visit_expr(&b.right, None, false, false, false)?;
            }
            Expression::UnaryExpression(u) => self.visit_expr(&u.argument, None, false, false, false)?,
            Expression::AssignmentExpression(a) => self.visit_expr(&a.right, None, false, false, false)?,
            Expression::SequenceExpression(s) => {
                for e in &s.expressions {
                    self.visit_expr(e, None, false, false, false)?;
                }
            }
            Expression::ArrayExpression(a) => {
                for el in &a.elements {
                    match el {
                        ArrayExpressionElement::SpreadElement(s) => {
                            self.visit_expr(&s.argument, None, false, false, false)?;
                        }
                        _ => {
                            if let Some(e) = el.as_expression() {
                                self.visit_expr(e, None, false, false, false)?;
                            }
                        }
                    }
                }
            }
            Expression::ObjectExpression(o) => {
                for prop in &o.properties {
                    match prop {
                        ObjectPropertyKind::ObjectProperty(p) => {
                            if p.shorthand {
                                if let Expression::Identifier(id) = &p.value {
                                    if let Some(repl) = self.prop_alias_replacement(id) {
                                        self.patches.replace(
                                            p.span.start,
                                            p.span.end,
                                            format!("{}: {repl}", id.name.as_str()),
                                        );
                                        continue;
                                    }
                                    if let Some((param, key)) = self.destructured_prop_of(id) {
                                        self.patches.replace(
                                            p.span.start,
                                            p.span.end,
                                            format!("{}: {param}.{key}", id.name.as_str()),
                                        );
                                        continue;
                                    }
                                }
                            }
                            self.visit_expr(&p.value, None, false, false, false)?;
                        }
                        ObjectPropertyKind::MethodProperty(m) => {
                            self.visit_function(&m.value)?;
                        }
                        ObjectPropertyKind::SpreadProperty(s) => {
                            self.visit_expr(&s.argument, None, false, false, false)?;
                        }
                    }
                }
            }
            Expression::TemplateLiteral(t) => {
                for e in &t.expressions {
                    self.visit_expr(e, None, false, false, false)?;
                }
            }
            Expression::StaticMemberExpression(m) => {
                if let Some((pname, k1, k2)) = self
                    .analysis
                    .prop_field_rewrites
                    .get(&(m.span.start, m.span.end))
                    .cloned()
                {
                    let pf = self.state.helper("_$propField");
                    self.patches.replace(
                        m.span.start,
                        m.span.end,
                        format!(
                            "{pf}({pname}, {}, {})",
                            js_string_literal(&k1),
                            js_string_literal(&k2)
                        ),
                    );
                    return Ok(());
                }
                self.visit_expr(&m.object, None, false, false, false)?;
            }
            Expression::ComputedMemberExpression(m) => {
                if let Some((pname, k1, k2)) = self
                    .analysis
                    .prop_field_rewrites
                    .get(&(m.span.start, m.span.end))
                    .cloned()
                {
                    let pf = self.state.helper("_$propField");
                    self.patches.replace(
                        m.span.start,
                        m.span.end,
                        format!(
                            "{pf}({pname}, {}, {})",
                            js_string_literal(&k1),
                            js_string_literal(&k2)
                        ),
                    );
                    return Ok(());
                }
                self.visit_expr(&m.object, None, false, false, false)?;
                self.visit_expr(&m.expression, None, false, false, false)?;
            }
            Expression::NewExpression(n) => {
                self.visit_expr(&n.callee, None, false, false, false)?;
                for a in &n.arguments {
                    if let Some(e) = a.as_expression() {
                        self.visit_expr(e, None, false, false, false)?;
                    }
                }
            }
            Expression::ChainExpression(c) => match &c.expression {
                ChainElement::CallExpression(call) => {
                    self.visit_expr(&call.callee, None, false, false, false)?;
                    for a in &call.arguments {
                        if let Some(e) = a.as_expression() {
                            self.visit_expr(e, None, false, false, false)?;
                        }
                    }
                }
                ChainElement::StaticMemberExpression(m) => {
                    self.visit_expr(&m.object, None, false, false, false)?
                }
                ChainElement::ComputedMemberExpression(m) => {
                    self.visit_expr(&m.object, None, false, false, false)?;
                    self.visit_expr(&m.expression, None, false, false, false)?;
                }
                _ => {}
            },
            Expression::AwaitExpression(a) => self.visit_expr(&a.argument, None, false, false, false)?,
            Expression::TSAsExpression(e) => self.visit_expr(&e.expression, None, false, false, false)?,
            Expression::TSSatisfiesExpression(e) => {
                self.visit_expr(&e.expression, None, false, false, false)?
            }
            Expression::TSNonNullExpression(e) => {
                self.visit_expr(&e.expression, None, false, false, false)?
            }
            _ => {}
        }
        Ok(())
    }

    fn destructured_prop_of(&self, id: &IdentifierReference<'_>) -> Option<(String, String)> {
        let rid = id.reference_id.get()?;
        let sid = self.semantic.scoping().get_reference(rid).symbol_id()?;
        self.analysis.destructured_prop_bindings.get(&sid).cloned()
    }

    fn prop_alias_replacement(&mut self, id: &IdentifierReference<'_>) -> Option<String> {
        let rid = id.reference_id.get()?;
        let sid = self.semantic.scoping().get_reference(rid).symbol_id()?;
        let info = self.analysis.prop_alias_bindings.get(&sid)?.clone();
        if self
            .analysis
            .prop_alias_field_spans
            .contains(&(id.span.start, id.span.end))
            && info.chain.len() >= 2
        {
            let pf = self.state.helper("_$propField");
            let mut out = format!(
                "{pf}({}, {}, {})",
                info.props_name,
                js_string_literal(&info.chain[0]),
                js_string_literal(&info.chain[1])
            );
            for k in &info.chain[2..] {
                out.push_str(&format_member_access(k));
            }
            return Some(out);
        }
        let mut out = info.props_name;
        for k in &info.chain {
            out.push_str(&format_member_access(k));
        }
        Some(out)
    }

    fn expr_claims_dom(&self, code: &str) -> bool {
        code.contains("_$claim") || code.contains("_$createComponent") || code.contains("_$members")
    }

    // =========================================================================
    // Expression emitter (recursively lowers nested JSX, row item reads,
    // destructured props, auto-selector rewrites, and TS strips inside a span)
    // =========================================================================

    pub fn emit_expr(
        &mut self,
        expr: &'a Expression<'a>,
        allow_auto_selector: bool,
    ) -> Result<String, &'static str> {
        // Direct JSX fast path
        match expr {
            Expression::JSXElement(el) => {
                let mut setup = Vec::new();
                let res = self.lower_jsx_element(el, None, &mut setup, false, true)?;
                if setup.is_empty() {
                    return Ok(res);
                }
                return Ok(format!("(() => {})()", format_block_return(&setup, &res)));
            }
            Expression::JSXFragment(fr) => {
                let mut setup = Vec::new();
                let res = self.lower_jsx_fragment(fr, &mut setup)?;
                if setup.is_empty() {
                    return Ok(res);
                }
                return Ok(format!("(() => {})()", format_block_return(&setup, &res)));
            }
            _ => {}
        }

        let span = expr.span();
        // Fast zero-copy path if no nested JSX, no active row rewrite, no destructured props, no TS erasures in span
        let has_ts = self
            .ts_erasures
            .iter()
            .any(|&(s, e)| s >= span.start && e <= span.end);
        if !self.analysis.span_has_jsx(span)
            && self.row_stack.is_empty()
            && self.analysis.destructured_prop_bindings.is_empty()
            && self.analysis.prop_alias_bindings.is_empty()
            && !self.analysis.has_prop_field_in_span(span)
            && !has_ts
        {
            return Ok(self.source[span.start as usize..span.end as usize].to_string());
        }

        let mut local_patches = PatchSet::new();
        for &(s, e) in &self.ts_erasures {
            if s >= span.start && e <= span.end && !self.is_inside_any_jsx(s, e) {
                local_patches.replace(s, e, String::new());
            }
        }
        self.collect_expr_patches(expr, &mut local_patches, allow_auto_selector)?;
        Ok(local_patches.apply(&self.source[span.start as usize..span.end as usize], span.start))
    }

    fn collect_expr_patches(
        &mut self,
        expr: &'a Expression<'a>,
        patches: &mut PatchSet,
        allow_auto_selector: bool,
    ) -> Result<(), &'static str> {
        // Auto-selector check on `sel() === row.id` / `sel() !== row.id`
        if allow_auto_selector && self.state.auto_selector && !self.row_stack.is_empty() {
            if let Expression::BinaryExpression(bin) = expr {
                let matched = {
                    let rcx = self.rcx();
                    match_auto_selector(bin, &rcx)
                };
                if let Some((negated, src_id, key_expr)) = matched {
                    let sel_var = self.get_or_create_selector(src_id, bin)?;
                    let key_code = self.emit_expr(key_expr, false)?;
                    let repl = if negated {
                        format!("!{sel_var}({key_code})")
                    } else {
                        format!("{sel_var}({key_code})")
                    };
                    patches.replace(bin.span.start, bin.span.end, repl);
                    return Ok(());
                }
            }
        }

        match expr {
            Expression::JSXElement(el) => {
                let mut setup = Vec::new();
                let res = self.lower_jsx_element(el, None, &mut setup, false, true)?;
                let code = if setup.is_empty() {
                    res
                } else {
                    format!("(() => {})()", format_block_return(&setup, &res))
                };
                patches.replace(el.span.start, el.span.end, code);
            }
            Expression::JSXFragment(fr) => {
                let mut setup = Vec::new();
                let res = self.lower_jsx_fragment(fr, &mut setup)?;
                let code = if setup.is_empty() {
                    res
                } else {
                    format!("(() => {})()", format_block_return(&setup, &res))
                };
                patches.replace(fr.span.start, fr.span.end, code);
            }
            Expression::StaticMemberExpression(m) => {
                if let Some((pname, k1, k2)) = self
                    .analysis
                    .prop_field_rewrites
                    .get(&(m.span.start, m.span.end))
                    .cloned()
                {
                    let pf = self.state.helper("_$propField");
                    patches.replace(
                        m.span.start,
                        m.span.end,
                        format!(
                            "{pf}({pname}, {}, {})",
                            js_string_literal(&k1),
                            js_string_literal(&k2)
                        ),
                    );
                    return Ok(());
                }
                // Keyed row item property read: `item.text` -> `_$item(_item$0, "text").text`
                // UNLESS `prop == row.key_prop` (constant for the lifetime of the keyed row!)
                if let Expression::Identifier(obj_id) = &m.object {
                    if let Some(row) = self.row_stack.last().cloned() {
                        if self.symbol_of(obj_id) == Some(row.item_symbol) {
                            let prop = m.property.name.as_str();
                            if row.key_prop.as_deref() == Some(prop) {
                                return Ok(());
                            }
                            let item_fn = self.state.helper("_$item");
                            patches.replace(
                                obj_id.span.start,
                                obj_id.span.end,
                                format!("{item_fn}({}, {})", row.cell_name, js_string_literal(prop)),
                            );
                            return Ok(());
                        }
                    }
                }
                self.collect_expr_patches(&m.object, patches, allow_auto_selector)?;
            }
            Expression::Identifier(id) => {
                // Whole row item read: `item` -> `_$item(_item$0)`
                if let Some(row) = self.row_stack.last().cloned() {
                    if !row.key_is_whole_item && self.symbol_of(id) == Some(row.item_symbol) {
                        let item_fn = self.state.helper("_$item");
                        patches.replace(
                            id.span.start,
                            id.span.end,
                            format!("{item_fn}({})", row.cell_name),
                        );
                        return Ok(());
                    }
                }
                if let Some(repl) = self.prop_alias_replacement(id) {
                    patches.replace(id.span.start, id.span.end, repl);
                } else if let Some((param, key)) = self.destructured_prop_of(id) {
                    patches.replace(id.span.start, id.span.end, format!("{param}.{key}"));
                }
            }
            Expression::CallExpression(c) => {
                // If callee is `item.method(...)`, `item` must be rewritten as whole `_$item(_item$0)` (not keyed field)
                if let Expression::StaticMemberExpression(m) = &c.callee {
                    if let Expression::Identifier(obj_id) = &m.object {
                        if let Some(row) = self.row_stack.last().cloned() {
                            if self.symbol_of(obj_id) == Some(row.item_symbol) {
                                let item_fn = self.state.helper("_$item");
                                patches.replace(
                                    obj_id.span.start,
                                    obj_id.span.end,
                                    format!("{item_fn}({})", row.cell_name),
                                );
                                for arg in &c.arguments {
                                    if let Some(e) = arg.as_expression() {
                                        self.collect_expr_patches(e, patches, false)?;
                                    } else if let Argument::SpreadElement(s) = arg {
                                        self.collect_expr_patches(&s.argument, patches, false)?;
                                    }
                                }
                                return Ok(());
                            }
                        }
                    }
                }
                self.collect_expr_patches(&c.callee, patches, false)?;
                for arg in &c.arguments {
                    match arg {
                        Argument::SpreadElement(s) => {
                            self.collect_expr_patches(&s.argument, patches, false)?
                        }
                        _ => {
                            if let Some(e) = arg.as_expression() {
                                self.collect_expr_patches(e, patches, false)?;
                            }
                        }
                    }
                }
            }
            Expression::ConditionalExpression(c) => {
                self.collect_expr_patches(&c.test, patches, allow_auto_selector)?;
                self.collect_expr_patches(&c.consequent, patches, allow_auto_selector)?;
                self.collect_expr_patches(&c.alternate, patches, allow_auto_selector)?;
            }
            Expression::LogicalExpression(l) => {
                self.collect_expr_patches(&l.left, patches, allow_auto_selector)?;
                self.collect_expr_patches(&l.right, patches, allow_auto_selector)?;
            }
            Expression::BinaryExpression(b) => {
                self.collect_expr_patches(&b.left, patches, allow_auto_selector)?;
                self.collect_expr_patches(&b.right, patches, allow_auto_selector)?;
            }
            Expression::UnaryExpression(u) => {
                self.collect_expr_patches(&u.argument, patches, allow_auto_selector)?;
            }
            Expression::ParenthesizedExpression(p) => {
                self.collect_expr_patches(&p.expression, patches, allow_auto_selector)?;
            }
            Expression::TemplateLiteral(t) => {
                for e in &t.expressions {
                    self.collect_expr_patches(e, patches, allow_auto_selector)?;
                }
            }
            Expression::ArrayExpression(a) => {
                for el in &a.elements {
                    match el {
                        ArrayExpressionElement::SpreadElement(s) => {
                            self.collect_expr_patches(&s.argument, patches, false)?;
                        }
                        _ => {
                            if let Some(e) = el.as_expression() {
                                self.collect_expr_patches(e, patches, allow_auto_selector)?;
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
                                    if let Some(row) = self.row_stack.last().cloned() {
                                        if self.symbol_of(id) == Some(row.item_symbol) {
                                            let item_fn = self.state.helper("_$item");
                                            patches.replace(
                                                prop.span.start,
                                                prop.span.end,
                                                format!(
                                                    "{}: {item_fn}({})",
                                                    id.name.as_str(),
                                                    row.cell_name
                                                ),
                                            );
                                            continue;
                                        }
                                    }
                                    if let Some(repl) = self.prop_alias_replacement(id) {
                                        patches.replace(
                                            prop.span.start,
                                            prop.span.end,
                                            format!("{}: {repl}", id.name.as_str()),
                                        );
                                        continue;
                                    }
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
                            if let Some(ke) = prop.key.as_expression() {
                                self.collect_expr_patches(ke, patches, false)?;
                            }
                            self.collect_expr_patches(&prop.value, patches, allow_auto_selector)?;
                        }
                        ObjectPropertyKind::MethodProperty(m) => {
                            if let Some(body) = &m.value.body {
                                for s in &body.statements {
                                    self.collect_stmt_patches(s, patches, false)?;
                                }
                            }
                        }
                        ObjectPropertyKind::SpreadProperty(s) => {
                            self.collect_expr_patches(&s.argument, patches, false)?;
                        }
                    }
                }
            }
            Expression::ComputedMemberExpression(m) => {
                if let Some((pname, k1, k2)) = self
                    .analysis
                    .prop_field_rewrites
                    .get(&(m.span.start, m.span.end))
                    .cloned()
                {
                    let pf = self.state.helper("_$propField");
                    patches.replace(
                        m.span.start,
                        m.span.end,
                        format!(
                            "{pf}({pname}, {}, {})",
                            js_string_literal(&k1),
                            js_string_literal(&k2)
                        ),
                    );
                    return Ok(());
                }
                self.collect_expr_patches(&m.object, patches, false)?;
                self.collect_expr_patches(&m.expression, patches, false)?;
            }
            Expression::ArrowFunctionExpression(a) => match &a.body {
                ArrowFunctionBody::FunctionBody(fb) => {
                    for s in &fb.statements {
                        self.collect_stmt_patches(s, patches, false)?;
                    }
                }
                other => {
                    if let Some(e) = other.as_expression() {
                        let nested_sel = allow_auto_selector && a.params.items.is_empty();
                        self.collect_expr_patches(e, patches, nested_sel)?;
                    }
                }
            },
            Expression::FunctionExpression(f) => {
                if let Some(body) = &f.body {
                    for s in &body.statements {
                        self.collect_stmt_patches(s, patches, false)?;
                    }
                }
            }
            Expression::AssignmentExpression(a) => {
                self.collect_expr_patches(&a.right, patches, false)?;
            }
            Expression::SequenceExpression(s) => {
                for e in &s.expressions {
                    self.collect_expr_patches(e, patches, false)?;
                }
            }
            Expression::NewExpression(n) => {
                self.collect_expr_patches(&n.callee, patches, false)?;
                for arg in &n.arguments {
                    if let Some(e) = arg.as_expression() {
                        self.collect_expr_patches(e, patches, false)?;
                    }
                }
            }
            Expression::ChainExpression(c) => match &c.expression {
                ChainElement::CallExpression(call) => {
                    self.collect_expr_patches(&call.callee, patches, false)?;
                    for a in &call.arguments {
                        if let Some(e) = a.as_expression() {
                            self.collect_expr_patches(e, patches, false)?;
                        }
                    }
                }
                ChainElement::StaticMemberExpression(m) => {
                    self.collect_expr_patches(&m.object, patches, false)?;
                }
                ChainElement::ComputedMemberExpression(m) => {
                    self.collect_expr_patches(&m.object, patches, false)?;
                    self.collect_expr_patches(&m.expression, patches, false)?;
                }
                _ => {}
            },
            Expression::TSAsExpression(e) => {
                self.collect_expr_patches(&e.expression, patches, allow_auto_selector)?;
            }
            Expression::TSSatisfiesExpression(e) => {
                self.collect_expr_patches(&e.expression, patches, allow_auto_selector)?;
            }
            Expression::TSNonNullExpression(e) => {
                self.collect_expr_patches(&e.expression, patches, allow_auto_selector)?;
            }
            Expression::AwaitExpression(a) => {
                self.collect_expr_patches(&a.argument, patches, false)?;
            }
            _ => {}
        }
        Ok(())
    }

    fn collect_stmt_patches(
        &mut self,
        stmt: &'a Statement<'a>,
        patches: &mut PatchSet,
        allow_auto_selector: bool,
    ) -> Result<(), &'static str> {
        match stmt {
            Statement::ExpressionStatement(e) => {
                self.collect_expr_patches(&e.expression, patches, allow_auto_selector)?
            }
            Statement::ReturnStatement(r) => {
                if let Some(arg) = &r.argument {
                    self.collect_expr_patches(arg, patches, allow_auto_selector)?;
                }
            }
            Statement::VariableDeclaration(v) => {
                for d in &v.declarations {
                    if let Some(init) = &d.init {
                        self.collect_expr_patches(init, patches, false)?;
                    }
                }
            }
            Statement::BlockStatement(b) => {
                for s in &b.body {
                    self.collect_stmt_patches(s, patches, false)?;
                }
            }
            Statement::IfStatement(i) => {
                self.collect_expr_patches(&i.test, patches, false)?;
                self.collect_stmt_patches(&i.consequent, patches, false)?;
                if let Some(alt) = &i.alternate {
                    self.collect_stmt_patches(alt, patches, false)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn symbol_of(&self, id: &IdentifierReference<'_>) -> Option<SymbolId> {
        id.reference_id
            .get()
            .and_then(|rid| self.semantic.scoping().get_reference(rid).symbol_id())
    }

    fn get_or_create_selector(
        &mut self,
        src_id: &IdentifierReference<'_>,
        bin: &BinaryExpression<'_>,
    ) -> Result<String, &'static str> {
        // Check `/* @what-no-selector */` comment pragma anywhere before the expression
        if self.has_no_selector_pragma(bin.span) {
            return Err("no_selector_pragma");
        }
        let name = src_id.name.as_str().to_string();
        if let Some(existing) = self.selector_ids.get(&name) {
            return Ok(existing.clone());
        }
        let sel_var = self.state.unique_name("_sel$");
        let create_sel = self.state.helper("_$createSelector");
        let is_proven_signal = self
            .symbol_of(src_id)
            .is_some_and(|sid| self.analysis.signal_symbols.contains(&sid));
        let decl = if is_proven_signal {
            format!("const {sel_var} = {create_sel}({name});")
        } else {
            let k_param = self.state.unique_name("_k$");
            format!(
                "const {sel_var} = typeof {name} === \"function\" ? {create_sel}({name}) : ({k_param}) => {name}() === {k_param};"
            )
        };
        self.selector_decls.push(decl);
        self.selector_ids.insert(name.clone(), sel_var.clone());

        // Record metadata matching babel/auto-selector.js:152-154
        let (line, column) = byte_to_line_col(self.source, bin.span.start as usize);
        self.state.auto_selectors.push(AutoSelectorRecord {
            source: name,
            comparison: self.source[bin.span.start as usize..bin.span.end as usize].to_string(),
            line,
            column,
        });
        Ok(sel_var)
    }

    fn has_no_selector_pragma(&self, span: Span) -> bool {
        self.semantic.comments().iter().any(|c| {
            c.span.end <= span.start
                && self.source[c.span.start as usize..c.span.end as usize]
                    .contains("@what-no-selector")
        })
    }

    // =========================================================================
    // Core JSX Element / Fragment / Component / Control Flow Lowering
    // =========================================================================

    fn lower_jsx_element(
        &mut self,
        el: &'a JSXElement<'a>,
        parent_ns: Option<Namespace>,
        setup: &mut Vec<String>,
        is_hydrate_root: bool,
        _in_place: bool,
    ) -> Result<String, &'static str> {
        if is_component_element(el) {
            return self.lower_component_element(el, parent_ns, setup, is_hydrate_root);
        }

        let tag = jsx_element_name_str(&el.opening_element.name).ok_or("jsx_namespaced_tag")?;
        let ns = element_namespace(parent_ns, &tag);

        // Non-list keyed intrinsic element: wrap in `_$keyed(() => key, () => { ... })`
        if let Some(key_attr) = element_has_key_attr(el) {
            if !self.analysis.row_key_elements.contains(&el.span.start) {
                let key_expr_str = self.lower_key_attr_value(key_attr)?;
                let mut inner_setup = Vec::new();
                let inner_el = self.lower_intrinsic_element(el, &tag, ns, &mut inner_setup, true)?;
                let keyed_fn = self.state.helper("_$keyed");
                let body = if inner_setup.is_empty() {
                    inner_el
                } else {
                    format_block_return(&inner_setup, &inner_el)
                };
                return Ok(format!("{keyed_fn}(() => {key_expr_str}, () => {body})"));
            }
        }

        self.lower_intrinsic_element(el, &tag, ns, setup, false)
    }

    fn lower_key_attr_value(&mut self, attr: &'a JSXAttribute<'a>) -> Result<String, &'static str> {
        match &attr.value {
            Some(JSXAttributeValue::StringLiteral(s)) => {
                let raw_s = s.value.as_str().ok_or("lone_surrogate")?;
                let d = decode_jsx_entities(raw_s).ok_or("unknown_jsx_entity")?;
                Ok(js_string_literal(&d))
            }
            Some(JSXAttributeValue::ExpressionContainer(ec)) => {
                if let Some(e) = ec.expression.as_expression() {
                    self.emit_expr(e, false)
                } else {
                    Ok("undefined".to_string())
                }
            }
            None => Ok("true".to_string()),
            _ => Err("complex_key_attr"),
        }
    }

    fn lower_intrinsic_element(
        &mut self,
        el: &'a JSXElement<'a>,
        tag: &str,
        ns: Namespace,
        setup: &mut Vec<String>,
        ignore_key: bool,
    ) -> Result<String, &'static str> {
        let row_key_span = if ignore_key || self.analysis.row_key_elements.contains(&el.span.start) {
            Some(el.span.start)
        } else {
            None
        };

        // 1. Build static template HTML
        let mut raw_html = String::new();
        let mut is_purely_static = true;
        self.build_static_html(el, tag, ns, row_key_span, &mut raw_html, &mut is_purely_static)?;
        if raw_html.is_empty() {
            return Err("empty_template_html");
        }

        // Wrap non-root SVG/MathML fragments & strip trailing closing tags
        let (final_html, flag) = if ns == Namespace::Svg && tag != "svg" {
            (
                strip_trailing_closing_tags(&format!("<svg>{raw_html}</svg>")).to_string(),
                2u8,
            )
        } else if ns == Namespace::Math && tag != "math" {
            (
                strip_trailing_closing_tags(&format!("<math>{raw_html}</math>")).to_string(),
                2u8,
            )
        } else {
            (strip_trailing_closing_tags(&raw_html).to_string(), 0u8)
        };

        // Track module-level flags (`select`/`option`, `FIELD_TAGS`)
        self.mark_subtree_module_flags(el, tag, ns);

        let tmpl_var = self.state.get_or_create_template(final_html, flag);

        // 2. Purely static fast path
        if is_purely_static {
            if self.state.hydratable {
                let claim = if is_form_control(tag) {
                    self.state.helper("_$claimControl")
                } else {
                    self.state.helper("_$claim")
                };
                return Ok(format!("{claim}({tmpl_var})"));
            }
            return Ok(format!("{tmpl_var}()"));
        }

        // 3. Dynamic root element
        let el_id = self.state.unique_name("_el$");

        if self.state.hydratable {
            let mut body_stmts = Vec::new();
            let mut stepped = false;
            self.apply_element_attrs(el, tag, ns, &el_id, &mut body_stmts)?;
            self.apply_element_children(el, tag, ns, &el_id, row_key_span, &mut body_stmts, &mut stepped)?;

            let writes_content = element_writes_content(el);
            let mut claim_flags: u8 = 0;
            if stepped {
                claim_flags |= 1;
            }
            if writes_content {
                claim_flags |= 2;
            }
            let owned = self.compute_owned_attrs(el, tag, ns);
            let claim_fn = if is_form_control(tag) {
                self.state.helper("_$claimControl")
            } else {
                self.state.helper("_$claim")
            };
            let claim_call = if let Some(owned_str) = owned {
                format!("{claim_fn}({tmpl_var}, {claim_flags}, {})", js_string_literal(&owned_str))
            } else if claim_flags != 0 {
                format!("{claim_fn}({tmpl_var}, {claim_flags})")
            } else {
                format!("{claim_fn}({tmpl_var})")
            };
            setup.push(format!("const {el_id} = {claim_call};"));
            setup.extend(body_stmts);
            if stepped {
                let exit_fn = self.state.helper("_$exit");
                setup.push(format!("{exit_fn}();"));
            }
            Ok(el_id)
        } else {
            setup.push(format!("const {el_id} = {tmpl_var}();"));
            let mut dummy = false;
            self.apply_element_attrs(el, tag, ns, &el_id, setup)?;
            self.apply_element_children(el, tag, ns, &el_id, row_key_span, setup, &mut dummy)?;
            Ok(el_id)
        }
    }

    fn mark_subtree_module_flags(&mut self, el: &'a JSXElement<'a>, tag: &str, ns: Namespace) {
        if is_select_tag(tag) {
            self.state.makes_selects = true;
        }
        if is_field_tag(tag) {
            self.state.carries_fields = true;
        }
        for item in &el.opening_element.attributes {
            match item {
                JSXAttributeItem::SpreadAttribute(_) => {
                    self.state.carries_fields = true;
                    if ns == Namespace::Svg {
                        self.state.writes_xlink = true;
                    }
                }
                JSXAttributeItem::Attribute(a) => {
                    let raw = attr_raw_name(&a.name);
                    if is_inner_html_prop(&raw) {
                        self.state.carries_fields = true;
                    }
                    if ns == Namespace::Svg
                        && matches!(a.value, Some(JSXAttributeValue::ExpressionContainer(_)))
                        && ((raw.starts_with("xlink") && raw.len() > 5)
                            || (raw.starts_with("xml")
                                && raw != "xmlns"
                                && !raw.starts_with("xmlns")))
                    {
                        self.state.writes_xlink = true;
                    }
                }
            }
        }
        // Recurse into static intrinsic children so purely static templates containing
        // `<input>`, `<textarea>`, `<select>`, or `<option>` still emit `_$carryFields()` / `_$selects()`.
        let enc = static_string_attr_value(el, "encoding");
        let cns = child_namespace(ns, tag, enc.as_deref());
        for ch in &el.children {
            self.mark_child_module_flags(ch, cns);
        }
    }

    fn mark_child_module_flags(&mut self, ch: &'a JSXChild<'a>, cns: Namespace) {
        match ch {
            JSXChild::Element(ce) if !is_component_element(ce) => {
                if let Some(ctag) = jsx_element_name_str(&ce.opening_element.name) {
                    let child_ns = element_namespace(Some(cns), &ctag);
                    self.mark_subtree_module_flags(ce, &ctag, child_ns);
                }
            }
            JSXChild::Fragment(fr) => {
                for inner in &fr.children {
                    self.mark_child_module_flags(inner, cns);
                }
            }
            _ => {}
        }
    }

    /// Computes effective (non-shadowed) attribute indices matching `markup.js:140-155`.
    fn effective_attributes(&self, el: &'a JSXElement<'a>) -> Vec<(usize, &'a JSXAttributeItem<'a>)> {
        let attrs = &el.opening_element.attributes;
        let mut last_idx_by_writer: FxHashMap<String, usize> = FxHashMap::default();
        let mut has_spread = false;
        for (i, item) in attrs.iter().enumerate() {
            match item {
                JSXAttributeItem::SpreadAttribute(_) => has_spread = true,
                JSXAttributeItem::Attribute(a) => {
                    let raw = attr_raw_name(&a.name);
                    if !has_spread {
                        last_idx_by_writer.insert(writer_name(&raw), i);
                    }
                }
            }
        }
        if has_spread {
            return attrs.iter().enumerate().collect();
        }
        attrs
            .iter()
            .enumerate()
            .filter(|(i, item)| match item {
                JSXAttributeItem::SpreadAttribute(_) => true,
                JSXAttributeItem::Attribute(a) => {
                    let wn = writer_name(&attr_raw_name(&a.name));
                    last_idx_by_writer.get(&wn) == Some(i)
                }
            })
            .collect()
    }

    fn is_template_attr(
        &self,
        el: &'a JSXElement<'a>,
        tag: &str,
        a: &'a JSXAttribute<'a>,
        seen_spread: bool,
        seen_class_list: bool,
    ) -> bool {
        if seen_spread {
            return false;
        }
        let raw = attr_raw_name(&a.name);
        if raw == "key" || raw == "ref" || raw == "classList" || raw == "style" && matches!(a.value, Some(JSXAttributeValue::ExpressionContainer(_))) {
            return false;
        }
        if seen_class_list && (raw == "class" || raw == "className") {
            return false;
        }
        if is_event_attr_name(&raw)
            || raw.starts_with("bind:")
            || raw.contains('|')
            || is_inner_html_prop(&raw)
            || is_refused_attr(&raw)
            || is_field_prop(tag, &raw, el)
        {
            return false;
        }
        match &a.value {
            None => true,
            Some(JSXAttributeValue::StringLiteral(_)) => true,
            Some(JSXAttributeValue::ExpressionContainer(ec)) => {
                // Static string literal in `{ "foo" }` is dynamic in Babel DOM unless static attr;
                // JSXExpressionContainer is never a template attr in babel/dom.js.
                let _ = ec;
                false
            }
            _ => false,
        }
    }

    fn build_static_html(
        &self,
        el: &'a JSXElement<'a>,
        tag: &str,
        ns: Namespace,
        row_key_span: Option<u32>,
        out: &mut String,
        is_purely_static: &mut bool,
    ) -> Result<(), &'static str> {
        out.push('<');
        out.push_str(tag);

        let attrs = self.effective_attributes(el);
        let mut seen_spread = false;
        let mut seen_class_list = false;
        let mut prev_was_quoted = false;

        for (_, item) in &attrs {
            match item {
                JSXAttributeItem::SpreadAttribute(_) => {
                    seen_spread = true;
                    *is_purely_static = false;
                }
                JSXAttributeItem::Attribute(a) => {
                    let raw = attr_raw_name(&a.name);
                    if raw == "classList" {
                        seen_class_list = true;
                        *is_purely_static = false;
                        continue;
                    }
                    if raw == "key" {
                        continue;
                    }
                    if self.is_template_attr(el, tag, a, seen_spread, seen_class_list) {
                        let mname = markup_name(&raw);
                        match &a.value {
                            None => {
                                let (frag, quoted) =
                                    format_static_attr_dom(&mname, None, prev_was_quoted);
                                out.push_str(&frag);
                                prev_was_quoted = quoted;
                            }
                            Some(JSXAttributeValue::StringLiteral(s)) => {
                                let raw_s = s.value.as_str().ok_or("lone_surrogate")?;
                                let decoded = decode_jsx_entities(raw_s)
                                    .ok_or("unknown_jsx_entity")?;
                                let (frag, quoted) = format_static_attr_dom(
                                    &mname,
                                    Some(&decoded),
                                    prev_was_quoted,
                                );
                                out.push_str(&frag);
                                prev_was_quoted = quoted;
                            }
                            _ => {}
                        }
                    } else {
                        *is_purely_static = false;
                    }
                }
            }
        }
        out.push('>');

        if ns == Namespace::Html && is_void_element(tag) {
            return Ok(());
        }
        if tag == "noscript" {
            out.push_str("</noscript>");
            return Ok(());
        }

        let enc = static_string_attr_value(el, "encoding");
        let cns = child_namespace(ns, tag, enc.as_deref());
        let text_only = ns == Namespace::Html && (is_text_only_element(tag) || is_raw_text_element(tag));
        let slots = layout_children(&el.children, text_only, row_key_span)?;

        for slot in &slots {
            match &slot.kind {
                LayoutSlotKind::Text(t) => {
                    if ns == Namespace::Html && is_raw_text_element(tag) {
                        out.push_str(&encode_raw_text(tag, t));
                    } else {
                        out.push_str(&escape_html(t));
                    }
                }
                LayoutSlotKind::Element(child_el) => {
                    let ctag = jsx_element_name_str(&child_el.opening_element.name)
                        .ok_or("jsx_namespaced_tag")?;
                    let child_el_ns = element_namespace(Some(cns), &ctag);
                    self.build_static_html(
                        child_el,
                        &ctag,
                        child_el_ns,
                        None,
                        out,
                        is_purely_static,
                    )?;
                }
                LayoutSlotKind::Dynamic(_) | LayoutSlotKind::TextOnlyPacked(_) => {
                    *is_purely_static = false;
                    if matches!(slot.marker, Some(ChildMarker::Placeholder(_))) {
                        out.push_str("<!>");
                    }
                }
            }
        }

        out.push_str("</");
        out.push_str(tag);
        out.push('>');
        Ok(())
    }

    fn compute_owned_attrs(&self, el: &'a JSXElement<'a>, tag: &str, ns: Namespace) -> Option<String> {
        if ns == Namespace::Math
            || tag.contains('-')
            || is_select_tag(tag)
            || is_form_control(tag)
        {
            return None;
        }
        let attrs = self.effective_attributes(el);
        let mut owned = Vec::new();
        for (_, item) in &attrs {
            match item {
                JSXAttributeItem::SpreadAttribute(_) => return None,
                JSXAttributeItem::Attribute(a) => {
                    let raw = attr_raw_name(&a.name);
                    if raw == "classList" {
                        return None;
                    }
                    if self.is_template_attr(el, tag, a, false, false) {
                        continue;
                    }
                    if raw == "key" || raw == "ref" || is_event_attr_name(&raw) || raw.starts_with("bind:") || raw.contains('|') {
                        continue;
                    }
                    let prop = attribute_name(&raw);
                    if matches!(prop, "class" | "id" | "title") || is_enumerated_attr(prop) {
                        if !owned.iter().any(|x: &String| x == prop) {
                            owned.push(prop.to_string());
                        }
                    }
                }
            }
        }
        if owned.is_empty() {
            None
        } else {
            Some(owned.join(" "))
        }
    }

    fn apply_element_attrs(
        &mut self,
        el: &'a JSXElement<'a>,
        tag: &str,
        ns: Namespace,
        el_id: &str,
        stmts: &mut Vec<String>,
    ) -> Result<(), &'static str> {
        let attrs = self.effective_attributes(el);
        // Check spreads (`mergesSpreads` in babel/dom.js:365-382, 815-858)
        let spread_positions: Vec<usize> = attrs
            .iter()
            .enumerate()
            .filter_map(|(pos, (_, item))| {
                matches!(item, JSXAttributeItem::SpreadAttribute(_)).then_some(pos)
            })
            .collect();

        if let Some(&last_sp) = spread_positions.last() {
            let mut contested = spread_positions.len() >= 2;
            let mut seen_cl = false;
            if !contested {
                for (pos, (_, item)) in attrs[..last_sp].iter().enumerate() {
                    if let JSXAttributeItem::Attribute(a) = item {
                        let raw = attr_raw_name(&a.name);
                        if raw == "classList" {
                            seen_cl = true;
                        }
                        if raw.starts_with("bind:") || raw.contains('|') || raw.contains("__") {
                            continue;
                        }
                        if raw != "key" && raw != "ref" {
                            let in_tmpl = self.is_template_attr(el, tag, a, false, seen_cl);
                            let falls_back = attrs[pos + 1..].iter().any(|(_, later)| {
                                matches!(
                                    later,
                                    JSXAttributeItem::SpreadAttribute(sp)
                                        if self.rcx().is_live_spread(&sp.argument)
                                )
                            });
                            if !in_tmpl || falls_back {
                                contested = true;
                                break;
                            }
                        }
                    }
                }
            }
            if contested {
                if attrs.iter().any(|(_, item)| {
                    matches!(item, JSXAttributeItem::Attribute(a) if {
                        let r = attr_raw_name(&a.name);
                        r.starts_with("bind:") || r.contains('|') || r.contains("__")
                    })
                }) {
                    return Err("unmerged_attr_with_spread");
                }
                if matches!(tag, "select" | "option" | "optgroup") {
                    self.state.makes_selects = true;
                }
                let mut parts: Vec<String> = Vec::new();
                let mut cur_lit: Vec<String> = Vec::new();
                let mut refs: Vec<(String, bool)> = Vec::new();
                let mut seen_sp_m = false;
                let mut seen_cl_m = false;
                let flush_lit = |cur_lit: &mut Vec<String>, parts: &mut Vec<String>| {
                    if !cur_lit.is_empty() {
                        parts.push(format!("{{ __proto__: null, {} }}", cur_lit.join(", ")));
                        cur_lit.clear();
                    }
                };
                for (pos, (_, item)) in attrs.iter().enumerate() {
                    match item {
                        JSXAttributeItem::SpreadAttribute(sp) => {
                            seen_sp_m = true;
                            flush_lit(&mut cur_lit, &mut parts);
                            let code = self.emit_expr(&sp.argument, false)?;
                            parts.push(code);
                        }
                        JSXAttributeItem::Attribute(a) => {
                            let raw = attr_raw_name(&a.name);
                            if raw == "classList" {
                                seen_cl_m = true;
                            }
                            if raw == "key" {
                                continue;
                            }
                            let in_tmpl = self.is_template_attr(el, tag, a, seen_sp_m, seen_cl_m);
                            let falls_back = attrs[pos + 1..].iter().any(|(_, later)| {
                                matches!(
                                    later,
                                    JSXAttributeItem::SpreadAttribute(sp)
                                        if self.rcx().is_live_spread(&sp.argument)
                                )
                            });
                            if in_tmpl && !falls_back {
                                continue;
                            }
                            if raw == "ref" {
                                if let Some(JSXAttributeValue::ExpressionContainer(ec)) = &a.value {
                                    if let Some(expr) = ec.expression.as_expression() {
                                        let mut ref_stmts = Vec::new();
                                        let code = self.emit_expr(expr, false)?;
                                        match unwrap_parens(expr) {
                                            Expression::ArrowFunctionExpression(_)
                                            | Expression::FunctionExpression(_) => {
                                                ref_stmts.push(format!("({code})({el_id});"));
                                            }
                                            Expression::Identifier(id) => {
                                                let is_mut_var = self.symbol_of(id).is_some_and(|sid| {
                                                    let flags = self.semantic.scoping().symbol_flags(sid);
                                                    !flags.is_const_variable()
                                                });
                                                let apply_ref = self.state.helper("_$applyRef");
                                                if is_mut_var {
                                                    ref_stmts.push(format!(
                                                        "{code} = {code} != null && {code}.nodeType > 0 ? {el_id} : {apply_ref}({code}, {el_id});"
                                                    ));
                                                } else {
                                                    ref_stmts.push(format!("{apply_ref}({code}, {el_id});"));
                                                }
                                            }
                                            _ => {
                                                let apply_ref = self.state.helper("_$applyRef");
                                                ref_stmts.push(format!("{apply_ref}({code}, {el_id});"));
                                            }
                                        }
                                        for rs in ref_stmts {
                                            refs.push((rs, pos > last_sp));
                                        }
                                    }
                                }
                                continue;
                            }
                            let key_str = js_prop_key(&raw);
                            let (val_code, is_live) = match &a.value {
                                None => ("true".to_string(), false),
                                Some(JSXAttributeValue::StringLiteral(s)) => {
                                    let raw_s = s.value.as_str().ok_or("lone_surrogate")?;
                                    let d = decode_jsx_entities(raw_s)
                                        .ok_or("unknown_jsx_entity")?;
                                    (js_string_literal(&d), false)
                                }
                                Some(JSXAttributeValue::ExpressionContainer(ec)) => {
                                    let Some(expr) = ec.expression.as_expression() else {
                                        continue;
                                    };
                                    let inner = unwrap_parens(expr);
                                    let is_fn = matches!(
                                        inner,
                                        Expression::ArrowFunctionExpression(_)
                                            | Expression::FunctionExpression(_)
                                    );
                                    let reactive =
                                        !is_fn && self.rcx().is_potentially_reactive(expr);
                                    let mut code = self.emit_expr(expr, true)?;
                                    if reactive {
                                        if let Expression::Identifier(id) = inner {
                                            if self.rcx().is_local_signal_ident(id) {
                                                code = format!("{code}()");
                                            }
                                        }
                                    }
                                    (code, reactive)
                                }
                                _ => return Err("jsx_attr_value_element"),
                            };
                            if is_live {
                                cur_lit.push(format!("get {key_str}() {{ return {val_code}; }}"));
                            } else {
                                cur_lit.push(format!("{key_str}: {val_code}"));
                            }
                        }
                    }
                }
                flush_lit(&mut cur_lit, &mut parts);
                let sources = format!("[{}]", parts.join(", "));
                let any_live_sp = attrs.iter().any(|(_, item)| {
                    matches!(
                        item,
                        JSXAttributeItem::SpreadAttribute(sp)
                            if self.rcx().is_live_spread(&sp.argument)
                    )
                });
                let src_arg = if any_live_sp {
                    format!("() => {sources}")
                } else {
                    sources
                };
                let target = if is_field_tag(tag) {
                    let ctrl = self.state.helper("_$controlled");
                    format!("{ctrl}({el_id})")
                } else {
                    el_id.to_string()
                };
                let skip_ref = if refs.iter().any(|&(_, after)| after) {
                    ", [\"ref\"]"
                } else {
                    ""
                };
                let spreads = self.state.helper("_$spreads");
                stmts.push(format!("{spreads}({target}, {src_arg}{skip_ref});"));
                for (rs, _) in refs {
                    stmts.push(rs);
                }
                return Ok(());
            }
        }

        let mut delegated_on_el = false;
        let mut seen_spread = false;
        let mut seen_class_list = false;

        for (pos, (_, item)) in attrs.iter().enumerate() {
            match item {
                JSXAttributeItem::SpreadAttribute(sp) => {
                    seen_spread = true;
                    if matches!(tag, "select" | "option" | "optgroup") {
                        self.state.makes_selects = true;
                    }
                    let arg_code = self.emit_expr(&sp.argument, false)?;
                    let live = self.rcx().is_live_spread(&sp.argument);
                    let target = if is_field_tag(tag) {
                        let ctrl = self.state.helper("_$controlled");
                        format!("{ctrl}({el_id})")
                    } else {
                        el_id.to_string()
                    };
                    // Collect trailing attribute names written after the spread
                    let mut trailing = Vec::new();
                    for (_, after) in &attrs[pos + 1..] {
                        if let JSXAttributeItem::Attribute(a) = after {
                            let raw = attr_raw_name(&a.name);
                            if raw == "key" || raw == "ref" {
                                continue;
                            }
                            if is_event_attr_name(&raw) {
                                trailing.push(raw.to_ascii_lowercase());
                            } else {
                                let mapped = attribute_name(&raw);
                                trailing.push(mapped.to_string());
                                if mapped != raw {
                                    trailing.push(raw);
                                }
                            }
                        }
                    }
                    let trailing_arg = if trailing.is_empty() {
                        String::new()
                    } else {
                        let items: Vec<String> =
                            trailing.iter().map(|t| js_string_literal(t)).collect();
                        format!(", [{}]", items.join(", "))
                    };
                    if live {
                        let spreads = self.state.helper("_$spreads");
                        stmts.push(format!("{spreads}({target}, () => [{arg_code}]{trailing_arg});"));
                    } else {
                        let spread = self.state.helper("_$spread");
                        stmts.push(format!("{spread}({target}, {arg_code}{trailing_arg});"));
                    }
                }
                JSXAttributeItem::Attribute(a) => {
                    let raw = attr_raw_name(&a.name);
                    if raw == "classList" {
                        seen_class_list = true;
                    }
                    if raw == "key" {
                        continue;
                    }
                    if self.is_template_attr(el, tag, a, seen_spread, seen_class_list) {
                        continue;
                    }
                    // `ref`
                    if raw == "ref" {
                        if let Some(JSXAttributeValue::ExpressionContainer(ec)) = &a.value {
                            if let Some(expr) = ec.expression.as_expression() {
                                let code = self.emit_expr(expr, false)?;
                                match unwrap_parens(expr) {
                                    Expression::ArrowFunctionExpression(_)
                                    | Expression::FunctionExpression(_) => {
                                        stmts.push(format!("({code})({el_id});"));
                                    }
                                    Expression::Identifier(id) => {
                                        let is_mut_var = self.symbol_of(id).is_some_and(|sid| {
                                            let flags = self.semantic.scoping().symbol_flags(sid);
                                            !flags.is_const_variable()
                                        });
                                        let apply_ref = self.state.helper("_$applyRef");
                                        if is_mut_var {
                                            stmts.push(format!(
                                                "{code} = {code} != null && {code}.nodeType > 0 ? {el_id} : {apply_ref}({code}, {el_id});"
                                            ));
                                        } else {
                                            stmts.push(format!("{apply_ref}({code}, {el_id});"));
                                        }
                                    }
                                    _ => {
                                        let apply_ref = self.state.helper("_$applyRef");
                                        stmts.push(format!("{apply_ref}({code}, {el_id});"));
                                    }
                                }
                            }
                        }
                        continue;
                    }
                    // `bind:value` / `bind:checked`
                    if raw == "bind:value" || raw == "bind:checked" {
                        let Some(JSXAttributeValue::ExpressionContainer(ec)) = &a.value else {
                            return Err("bind_non_expr");
                        };
                        let Some(expr) = ec.expression.as_expression() else {
                            return Err("bind_empty_expr");
                        };
                        let sig = self.emit_expr(expr, false)?;
                        let eff = self.state.helper("_$effect");
                        if raw == "bind:value" {
                            stmts.push(format!("{eff}(() => ({el_id}.value = {sig}()));"));
                            stmts.push(format!(
                                "{el_id}.addEventListener(\"input\", e => {sig}.set(e.target.value));"
                            ));
                        } else {
                            stmts.push(format!("{eff}(() => ({el_id}.checked = {sig}()));"));
                            stmts.push(format!(
                                "{el_id}.addEventListener(\"change\", e => {sig}.set(e.target.checked));"
                            ));
                        }
                        continue;
                    }
                    // Events (`onClick`, `onInput`, `onClick|preventDefault`, `onClickCapture`, ...)
                    if is_event_attr_name(&raw) {
                        let Some(JSXAttributeValue::ExpressionContainer(ec)) = &a.value else {
                            continue;
                        };
                        let Some(expr) = ec.expression.as_expression() else {
                            continue;
                        };
                        let handler = self.emit_expr(expr, false)?;
                        self.emit_event_attr(el_id, &raw, &handler, &mut delegated_on_el, stmts)?;
                        continue;
                    }

                    // Dynamic or field attribute setter
                    let prop_name = attribute_name(&raw);
                    let bound = is_field_tag(tag)
                        && matches!(prop_name, "value" | "checked");
                    let (val_code, is_reactive) = match &a.value {
                        None => ("true".to_string(), false),
                        Some(JSXAttributeValue::StringLiteral(s)) => {
                            let raw_s = s.value.as_str().ok_or("lone_surrogate")?;
                            let d = decode_jsx_entities(raw_s)
                                .ok_or("unknown_jsx_entity")?;
                            (js_string_literal(&d), false)
                        }
                        Some(JSXAttributeValue::ExpressionContainer(ec)) => {
                            let Some(expr) = ec.expression.as_expression() else {
                                continue;
                            };
                            let reactive = self.rcx().is_potentially_reactive(expr);
                            let mut code = self.emit_expr(expr, true)?;
                            // Auto-invoke bare proven local signal identifier in dynamic attr
                            if reactive {
                                if let Expression::Identifier(id) = unwrap_parens(expr) {
                                    if self.rcx().is_local_signal_ident(id) {
                                        code = format!("{code}()");
                                    }
                                }
                            }
                            (code, reactive)
                        }
                        _ => return Err("jsx_attr_value_element"),
                    };

                    let setter = self.build_set_prop_call(tag, ns, el_id, prop_name, &val_code, bound);
                    if is_reactive {
                        let eff = self.state.helper("_$effect");
                        stmts.push(format!("{eff}(() => {setter});"));
                    } else {
                        stmts.push(format!("{setter};"));
                    }
                }
            }
        }
        Ok(())
    }

    fn emit_event_attr(
        &mut self,
        el_id: &str,
        raw: &str,
        handler: &str,
        delegated_on_el: &mut bool,
        stmts: &mut Vec<String>,
    ) -> Result<(), &'static str> {
        if raw.contains('|') || raw.contains("__") {
            return Err("event_modifiers");
        }
        let body = &raw[2..];
        let (event_raw, is_capture) = if body.ends_with("Capture") && !body.ends_with("PointerCapture") {
            (&body[..body.len() - 7], true)
        } else {
            (body, false)
        };
        let mut event = event_raw.to_ascii_lowercase();
        if event == "doubleclick" {
            event = "dblclick".to_string();
        }
        if !is_capture && is_delegated_event(&event) {
            self.state.register_delegated_event(&event);
            let delegate_fn = self.state.helper("_$delegate$");
            if !*delegated_on_el {
                stmts.push(format!("{delegate_fn}({el_id});"));
                *delegated_on_el = true;
            }
            stmts.push(format!("{el_id}.$${event} = {handler};"));
        } else {
            let on_fn = self.state.helper("_$on");
            if is_capture {
                stmts.push(format!(
                    "{on_fn}({el_id}, {}, {handler}, true);",
                    js_string_literal(&event)
                ));
            } else {
                stmts.push(format!(
                    "{on_fn}({el_id}, {}, {handler});",
                    js_string_literal(&event)
                ));
            }
        }
        Ok(())
    }

    fn build_set_prop_call(
        &mut self,
        tag: &str,
        ns: Namespace,
        el_id: &str,
        prop_name: &str,
        val_code: &str,
        bound: bool,
    ) -> String {
        if prop_name == "class" {
            if ns == Namespace::Svg {
                let f = self.state.helper("_$setClass");
                return format!("{f}({el_id}, {val_code})");
            }
            let f = self.state.helper("_$className");
            return format!("{f}({el_id}, {val_code})");
        }
        if prop_name == "classList" {
            let f = self.state.helper("_$setClassList");
            return format!("{f}({el_id}, {val_code})");
        }
        if prop_name == "style" {
            let f = self.state.helper("_$setStyle");
            return format!("{f}({el_id}, {val_code})");
        }
        if prop_name == "value" && matches!(tag, "input" | "textarea" | "select" | "option") {
            let f = self.state.helper("_$setValue");
            return if bound {
                format!("{f}({el_id}, {val_code}, 1)")
            } else {
                format!("{f}({el_id}, {val_code})")
            };
        }
        if prop_name == "checked" && tag == "input" {
            let f = self.state.helper("_$setChecked");
            return if bound {
                format!("{f}({el_id}, {val_code}, 1)")
            } else {
                format!("{f}({el_id}, {val_code})")
            };
        }
        if (tag == "input" && prop_name.eq_ignore_ascii_case("type"))
            || (tag == "select" && prop_name == "multiple")
        {
            let f = self.state.helper("_$retype");
            return format!("{f}({el_id}, {}, {val_code})", js_string_literal(prop_name));
        }
        if is_enumerated_attr(prop_name) {
            let f = self.state.helper("_$setAttr");
            return format!("{f}({el_id}, {}, {val_code})", js_string_literal(prop_name));
        }
        let f = self.state.helper("_$setProp");
        format!("{f}({el_id}, {}, {val_code})", js_string_literal(prop_name))
    }

    fn apply_element_children(
        &mut self,
        el: &'a JSXElement<'a>,
        tag: &str,
        ns: Namespace,
        el_id: &str,
        row_key_span: Option<u32>,
        stmts: &mut Vec<String>,
        stepped: &mut bool,
    ) -> Result<(), &'static str> {
        if tag == "noscript" || (ns == Namespace::Html && is_void_element(tag)) {
            return Ok(());
        }
        let enc = static_string_attr_value(el, "encoding");
        let cns = child_namespace(ns, tag, enc.as_deref());
        let text_only =
            ns == Namespace::Html && (is_text_only_element(tag) || is_raw_text_element(tag));
        let slots = layout_children(&el.children, text_only, row_key_span)?;
        if slots.is_empty() {
            return Ok(());
        }

        if self.state.hydratable {
            let mut skip: usize = 0;
            for slot in &slots {
                match &slot.kind {
                    LayoutSlotKind::Text(_) => {
                        skip += 1;
                    }
                    LayoutSlotKind::Element(child_el) => {
                        let ctag = jsx_element_name_str(&child_el.opening_element.name)
                            .ok_or("jsx_namespaced_tag")?;
                        let child_ns = element_namespace(Some(cns), &ctag);
                        self.mark_subtree_module_flags(child_el, &ctag, child_ns);
                        let mut dummy = String::new();
                        let mut child_static = true;
                        self.build_static_html(
                            child_el,
                            &ctag,
                            child_ns,
                            None,
                            &mut dummy,
                            &mut child_static,
                        )?;
                        if child_static {
                            skip += 1;
                        } else {
                            let child_id = self.state.unique_name("_el$");
                            let mut child_stmts = Vec::new();
                            let mut child_stepped = false;
                            self.apply_element_attrs(child_el, &ctag, child_ns, &child_id, &mut child_stmts)?;
                            self.apply_element_children(
                                child_el,
                                &ctag,
                                child_ns,
                                &child_id,
                                None,
                                &mut child_stmts,
                                &mut child_stepped,
                            )?;
                            let mut flags: u8 = 0;
                            if child_stepped {
                                flags |= 1;
                            }
                            if element_writes_content(child_el) {
                                flags |= 2;
                            }
                            let owned = self.compute_owned_attrs(child_el, &ctag, child_ns);
                            let next_fn = if is_form_control(&ctag) {
                                self.state.helper("_$control")
                            } else {
                                self.state.helper("_$next")
                            };
                            let call = if let Some(o) = owned {
                                format!("{next_fn}({skip}, {flags}, {})", js_string_literal(&o))
                            } else if flags != 0 {
                                format!("{next_fn}({skip}, {flags})")
                            } else {
                                format!("{next_fn}({skip})")
                            };
                            stmts.push(format!("const {child_id} = {call};"));
                            stmts.extend(child_stmts);
                            if child_stepped {
                                let exit_fn = self.state.helper("_$exit");
                                stmts.push(format!("{exit_fn}();"));
                            }
                            skip = 0;
                            *stepped = true;
                        }
                    }
                    LayoutSlotKind::Dynamic(dc) => {
                        if skip > 0 {
                            let skip_fn = self.state.helper("_$skip");
                            stmts.push(format!("{skip_fn}({skip});"));
                            skip = 0;
                        }
                        *stepped = true;
                        let marker = slot.marker.unwrap_or(ChildMarker::OnlyChild);
                        self.emit_dynamic_child(el_id, cns, *dc, marker, &FxHashMap::default(), stmts)?;
                    }
                    LayoutSlotKind::TextOnlyPacked(pieces) => {
                        if skip > 0 {
                            let skip_fn = self.state.helper("_$skip");
                            stmts.push(format!("{skip_fn}({skip});"));
                            skip = 0;
                        }
                        *stepped = true;
                        let marker = slot.marker.unwrap_or(ChildMarker::OnlyChild);
                        let arr_expr = self.emit_text_only_packed(pieces)?;
                        let flag = hydratable_marker_flag(marker);
                        let hole = self.state.helper("_$hole");
                        stmts.push(format!("{hole}({el_id}, {arr_expr}, {flag});"));
                    }
                }
            }
            return Ok(());
        }

        // Non-hydratable DOM: collect all needed DOM indices (dynamic child elements + markers)
        let mut needed_indices: Vec<usize> = Vec::new();
        let mut child_el_info: Vec<(usize, &'a JSXElement<'a>, String, Namespace, bool)> = Vec::new();
        for (slot_idx, slot) in slots.iter().enumerate() {
            match &slot.kind {
                LayoutSlotKind::Element(child_el) => {
                    let ctag = jsx_element_name_str(&child_el.opening_element.name)
                        .ok_or("jsx_namespaced_tag")?;
                    let child_ns = element_namespace(Some(cns), &ctag);
                    self.mark_subtree_module_flags(child_el, &ctag, child_ns);
                    let mut dummy = String::new();
                    let mut child_static = true;
                    self.build_static_html(
                        child_el,
                        &ctag,
                        child_ns,
                        None,
                        &mut dummy,
                        &mut child_static,
                    )?;
                    if !child_static {
                        if let Some(didx) = slot.dom_index {
                            needed_indices.push(didx);
                        }
                        child_el_info.push((slot_idx, child_el, ctag, child_ns, false));
                    }
                }
                LayoutSlotKind::Dynamic(_) | LayoutSlotKind::TextOnlyPacked(_) => {
                    if let Some(ChildMarker::BeforeNode(idx) | ChildMarker::Placeholder(idx)) =
                        slot.marker
                    {
                        needed_indices.push(idx);
                    }
                }
                LayoutSlotKind::Text(_) => {}
            }
        }

        // Deduplicate & sort needed_indices; capture chained variables when >= 2 refs (matching dom.js:1363-1386)
        let mut unique_indices = needed_indices.clone();
        unique_indices.sort_unstable();
        unique_indices.dedup();
        let mut idx_vars: FxHashMap<usize, String> = FxHashMap::default();

        if unique_indices.len() >= 2 || needed_indices.len() > unique_indices.len() {
            let mut prev_idx: Option<usize> = None;
            let mut prev_var = String::new();
            for &idx in &unique_indices {
                let var = self.state.unique_name("_el$");
                let access = match prev_idx {
                    None => build_child_access(el_id, idx),
                    Some(pi) => build_sibling_access(&prev_var, idx - pi),
                };
                stmts.push(format!("const {var} = {access};"));
                idx_vars.insert(idx, var.clone());
                prev_idx = Some(idx);
                prev_var = var;
            }
        } else if unique_indices.len() == 1 {
            // If the single needed index is a child element (not just a marker), bind it to a var
            let only = unique_indices[0];
            if child_el_info
                .iter()
                .any(|(si, _, _, _, _)| slots[*si].dom_index == Some(only))
            {
                let var = self.state.unique_name("_el$");
                stmts.push(format!("const {var} = {};", build_child_access(el_id, only)));
                idx_vars.insert(only, var);
            }
        }

        // Emit child element attrs/children and dynamic inserts in slot order
        for slot in &slots {
            match &slot.kind {
                LayoutSlotKind::Element(child_el) => {
                    let Some(didx) = slot.dom_index else { continue; };
                    if let Some(child_var) = idx_vars.get(&didx).cloned() {
                        if let Some((_, _, ctag, child_ns, _)) = child_el_info
                            .iter()
                            .find(|(_, ce, _, _, _)| ce.span == child_el.span)
                        {
                            let ctag = ctag.clone();
                            let child_ns = *child_ns;
                            let mut dummy = false;
                            self.apply_element_attrs(child_el, &ctag, child_ns, &child_var, stmts)?;
                            self.apply_element_children(
                                child_el,
                                &ctag,
                                child_ns,
                                &child_var,
                                None,
                                stmts,
                                &mut dummy,
                            )?;
                        }
                    }
                }
                LayoutSlotKind::Dynamic(dc) => {
                    let marker = slot.marker.unwrap_or(ChildMarker::OnlyChild);
                    self.emit_dynamic_child(el_id, cns, *dc, marker, &idx_vars, stmts)?;
                }
                LayoutSlotKind::TextOnlyPacked(pieces) => {
                    let marker = slot.marker.unwrap_or(ChildMarker::OnlyChild);
                    let arr_expr = self.emit_text_only_packed(pieces)?;
                    self.emit_insert_call(el_id, &arr_expr, marker, &idx_vars, false, false, stmts);
                }
                LayoutSlotKind::Text(_) => {}
            }
        }
        Ok(())
    }

    fn emit_text_only_packed(&mut self, pieces: &[TextOnlyPiece<'a>]) -> Result<String, &'static str> {
        let mut items = Vec::with_capacity(pieces.len());
        for p in pieces {
            match p {
                TextOnlyPiece::Text(t) => items.push(js_string_literal(t)),
                TextOnlyPiece::Expr(e) => {
                    let reactive = self.rcx().is_potentially_reactive(e);
                    let code = self.emit_expr(e, true)?;
                    if reactive {
                        items.push(format!("() => {code}"));
                    } else {
                        items.push(code);
                    }
                }
            }
        }
        Ok(format!("[{}]", items.join(", ")))
    }

    fn emit_dynamic_child(
        &mut self,
        el_id: &str,
        parent_ns: Namespace,
        dc: DynamicChild<'a>,
        marker: ChildMarker,
        idx_vars: &FxHashMap<usize, String>,
        stmts: &mut Vec<String>,
    ) -> Result<(), &'static str> {
        match dc {
            DynamicChild::Component(comp_el) => {
                let comp_code =
                    self.lower_component_element(comp_el, Some(parent_ns), stmts, false)?;
                let is_arrow = comp_code.starts_with("() =>");
                self.emit_insert_call(el_id, &comp_code, marker, idx_vars, false, is_arrow, stmts);
            }
            DynamicChild::KeyedIntrinsic(keyed_el) => {
                let code = self.lower_jsx_element(keyed_el, Some(parent_ns), stmts, false, true)?;
                self.emit_insert_call(el_id, &code, marker, idx_vars, false, false, stmts);
            }
            DynamicChild::Expr(expr) => {
                // 1. Direct placed prop: `{props.title}` or `{title}` -> `_$place(props, "title")`
                if let Some((param, key)) = self.rcx().extract_placed_prop(expr) {
                    let place = self.state.helper("_$place");
                    let val = if self.state.hydratable {
                        format!("{place}({param}, {}, 1)", js_string_literal(&key))
                    } else {
                        format!("{place}({param}, {})", js_string_literal(&key))
                    };
                    self.emit_insert_call(el_id, &val, marker, idx_vars, false, false, stmts);
                    return Ok(());
                }

                // 2. Keyed row plain field: `{item.text}` -> `_$field(el, _item$0, item.text, at, _f$0)`
                if let Some(chain) = self.rcx().extract_row_field_chain(expr) {
                    let row = self.row_stack.last().unwrap().clone();
                    let accessor = chain.join(".");
                    let reader_name = self.state.add_row_field_reader(format!("r => r.{accessor}"));
                    let init_val = format!("{}.{accessor}", row.item_orig_name);
                    if self.state.hydratable {
                        let hf = self.state.helper("_$hfield");
                        let flag = hydratable_marker_flag(marker);
                        stmts.push(format!(
                            "{hf}({el_id}, {}, {init_val}, {flag}, {reader_name});",
                            row.cell_name
                        ));
                    } else {
                        let f = self.state.helper("_$field");
                        let at = dom_marker_expr_required(el_id, marker, idx_vars);
                        stmts.push(format!(
                            "{f}({el_id}, {}, {init_val}, {at}, {reader_name});",
                            row.cell_name
                        ));
                    }
                    return Ok(());
                }

                // 3. Keyed `.map()` auto-lowering -> `_$mapArray(...)`
                if let Some((map_code, is_arrow)) = self.try_lower_map_expr(expr, stmts)? {
                    self.emit_insert_call(
                        el_id, &map_code, marker, idx_vars, false, is_arrow, stmts,
                    );
                    return Ok(());
                }

                // 4. Reactive vs Static expression
                let reactive = self.rcx().is_potentially_reactive(expr);
                if reactive {
                    // Hydratable bare identifier signal stays unwrapped (`dom.js:1506`)
                    if self.state.hydratable && matches!(unwrap_parens(expr), Expression::Identifier(_)) {
                        let code = self.emit_expr(expr, true)?;
                        self.emit_insert_call(el_id, &code, marker, idx_vars, false, false, stmts);
                        return Ok(());
                    }
                    let (body_code, plain) = self.lower_reactive_child_expr(expr, stmts)?;
                    let thunk = format!("() => {body_code}");
                    self.emit_insert_call(el_id, &thunk, marker, idx_vars, plain, true, stmts);
                } else {
                    let code = self.emit_expr(expr, false)?;
                    self.emit_insert_call(el_id, &code, marker, idx_vars, false, false, stmts);
                }
            }
        }
        Ok(())
    }

    fn lower_reactive_child_expr(
        &mut self,
        expr: &'a Expression<'a>,
        stmts: &mut Vec<String>,
    ) -> Result<(String, bool), &'static str> {
        // Branch memoization for ternary with JSX branches: `open() ? <div/> : <Empty/>`
        let inner = unwrap_parens(expr);
        if let Expression::ConditionalExpression(cond) = inner {
            if expr_yields_jsx(&cond.consequent) || expr_yields_jsx(&cond.alternate) {
                let test_code = self.emit_expr(&cond.test, true)?;
                let c_var = self.state.unique_name("_c$");
                let memo_fn = self.state.helper("_$memo");
                stmts.push(format!("const {c_var} = {memo_fn}(() => !!({test_code}));"));
                let cons = self.emit_expr(&cond.consequent, true)?;
                let alt = self.emit_expr(&cond.alternate, true)?;
                return Ok((format!("{c_var}() ? {cons} : {alt}"), false));
            }
        }
        if let Expression::LogicalExpression(log) = inner {
            if log.operator == LogicalOperator::And && expr_yields_jsx(&log.right) {
                let left_code = self.emit_expr(&log.left, true)?;
                let c_var = self.state.unique_name("_c$");
                let memo_fn = self.state.helper("_$memo");
                stmts.push(format!("const {c_var} = {memo_fn}(() => !!({left_code}));"));
                let right = self.emit_expr(&log.right, true)?;
                return Ok((format!("{c_var}() ? {right} : null"), false));
            }
        }
        let plain = !matches!(inner, Expression::Identifier(_)) && self.rcx().is_plain_read(inner);
        let code = self.emit_expr(inner, true)?;
        Ok((code, plain))
    }

    fn emit_insert_call(
        &mut self,
        el_id: &str,
        val_code: &str,
        marker: ChildMarker,
        idx_vars: &FxHashMap<usize, String>,
        plain: bool,
        is_arrow: bool,
        stmts: &mut Vec<String>,
    ) {
        if self.state.hydratable {
            let fn_name = self.state.helper(if plain { "_$hplain" } else { "_$hole" });
            let flag = hydratable_marker_flag(marker);
            stmts.push(format!("{fn_name}({el_id}, {val_code}, {flag});"));
            return;
        }
        if !plain && !is_arrow {
            self.state.needs_general_insert = true;
        }
        let fn_name = self.state.helper(if plain { "_$plain" } else { "_$insert" });
        match dom_marker_expr_opt(el_id, marker, idx_vars) {
            None => stmts.push(format!("{fn_name}({el_id}, {val_code});")),
            Some(m) => stmts.push(format!("{fn_name}({el_id}, {val_code}, {m});")),
        }
    }

    // =========================================================================
    // Keyed `.map()` Lowering (`_$mapArray` / `_$mapKeyed`)
    // =========================================================================

    fn try_lower_map_expr(
        &mut self,
        expr: &'a Expression<'a>,
        stmts: &mut Vec<String>,
    ) -> Result<Option<(String, bool)>, &'static str> {
        let inner = unwrap_parens(expr);
        // Unwrap 0-arg expression arrow `() => items().map(...)` (e.g. Customers.jsx)
        if let Expression::ArrowFunctionExpression(arrow) = inner {
            if arrow.params.items.is_empty() && arrow.params.rest.is_none() && !arrow.r#async {
                if let Some(body_expr) = arrow.body.as_expression() {
                    if let Some((code, is_arrow)) = self.try_lower_map_expr(body_expr, stmts)? {
                        return Ok(Some((code, is_arrow)));
                    }
                }
            }
            return Ok(None);
        }
        // Conditional / logical wrapping a keyed `.map()`: `cond ? items.map(...) : fallback`
        if let Expression::ConditionalExpression(cond) = inner {
            let mut cons_stmts = Vec::new();
            let mut alt_stmts = Vec::new();
            let cons_map = self.try_lower_map_expr(&cond.consequent, &mut cons_stmts)?;
            let alt_map = self.try_lower_map_expr(&cond.alternate, &mut alt_stmts)?;
            if cons_map.is_some() || alt_map.is_some() {
                let test_code = self.emit_expr(&cond.test, true)?;
                let c_var = self.state.unique_name("_c$");
                let memo_fn = self.state.helper("_$memo");
                stmts.push(format!("const {c_var} = {memo_fn}(() => !!({test_code}));"));
                let cons_code = match cons_map {
                    Some((c, _)) => c,
                    None => self.emit_expr(&cond.consequent, true)?,
                };
                let alt_code = match alt_map {
                    Some((a, _)) => a,
                    None => self.emit_expr(&cond.alternate, true)?,
                };
                return Ok(Some((
                    format!("() => {c_var}() ? {cons_code} : {alt_code}"),
                    true,
                )));
            }
            return Ok(None);
        }
        if let Expression::LogicalExpression(log) = inner {
            if log.operator == LogicalOperator::And {
                let mut right_stmts = Vec::new();
                if let Some((right_code, _)) = self.try_lower_map_expr(&log.right, &mut right_stmts)? {
                    let left_code = self.emit_expr(&log.left, true)?;
                    let c_var = self.state.unique_name("_c$");
                    let memo_fn = self.state.helper("_$memo");
                    stmts.push(format!("const {c_var} = {memo_fn}(() => !!({left_code}));"));
                    return Ok(Some((format!("() => {c_var}() ? {right_code} : null"), true)));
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
        let Some(key_attr) = element_has_key_attr(row_el) else {
            // Unkeyed `.map()`: in prod returns None (treated as normal reactive expr)
            return Ok(None);
        };
        // Only handle plain identifier first param `(item)` or `(item, i)` natively; bail on destructured row param
        let Some(first_param) = arrow.params.items.first() else {
            return Err("map_no_param");
        };
        let BindingPattern::BindingIdentifier(item_id) = &first_param.pattern else {
            return Err("map_destructured_param");
        };
        let Some(item_sid) = item_id.symbol_id.get() else {
            return Err("map_missing_sym");
        };
        if self.semantic.scoping().symbol_is_mutated(item_sid) {
            return Err("map_mutated_param");
        }
        let idx_info = if let Some(second) = arrow.params.items.get(1) {
            match &second.pattern {
                BindingPattern::BindingIdentifier(id) => {
                    Some((id.name.as_str().to_string(), id.symbol_id.get()))
                }
                _ => return Err("map_destructured_idx"),
            }
        } else {
            None
        };

        // Emit key function before pushing row context (`item => item.id`)
        let key_body = self.emit_expr_key(key_attr)?;
        let item_orig = item_id.name.as_str().to_string();
        let key_fn = match &idx_info {
            Some((idx_name, _)) if key_body.contains(idx_name.as_str()) => {
                format!("({item_orig}, {idx_name}) => {key_body}")
            }
            _ => format!("{item_orig} => {key_body}"),
        };

        // Source getter `() => source`
        let src_code = self.emit_expr(obj_expr, false)?;
        let src_thunk = if optional_chain {
            format!("() => {src_code} ?? []")
        } else {
            format!("() => {src_code}")
        };

        // Check whether key is bare `item` (`key={item}`) or direct `item.<key_prop>`
        let mut key_is_whole_item = false;
        let mut key_prop = None;
        if let Some(JSXAttributeValue::ExpressionContainer(ec)) = &key_attr.value {
            if let Some(kexpr) = ec.expression.as_expression().map(unwrap_parens) {
                match kexpr {
                    Expression::Identifier(kid) if self.symbol_of(kid) == Some(item_sid) => {
                        key_is_whole_item = true;
                    }
                    Expression::StaticMemberExpression(m) => {
                        if let Expression::Identifier(oid) = unwrap_parens(&m.object) {
                            if self.symbol_of(oid) == Some(item_sid) {
                                key_prop = Some(m.property.name.as_str().to_string());
                            }
                        }
                    }
                    _ => {}
                }
            }
        }

        // Push row context for `_$item(_item$0, "prop")` & `_$field`
        let cell_name = self.state.unique_name("_item$");
        let idx_param = match &idx_info {
            Some((n, _)) => n.clone(),
            None => self.state.unique_name("_i$"),
        };
        let row_ctx = RowContext {
            item_symbol: item_sid,
            item_orig_name: item_orig.clone(),
            cell_name: cell_name.clone(),
            index_symbol: idx_info.as_ref().and_then(|(_, s)| *s),
            key_is_whole_item,
            key_prop,
        };
        self.row_stack.push(row_ctx);
        let mut row_setup = Vec::new();
        let row_res = self.lower_jsx_element(row_el, None, &mut row_setup, false, true)?;
        self.row_stack.pop();

        // Check whether row used `_$item` inside a component / non-field read -> `fields: _$rowFields()`
        let row_body = if row_setup.is_empty() {
            row_res
        } else {
            format_block_return(&row_setup, &row_res)
        };
        let used_item_accessor = !key_is_whole_item
            && (row_body.contains(&format!("{cell_name},"))
                || row_body.contains(&format!("{cell_name})")));
        let used_field_only = !key_is_whole_item
            && !row_body.contains("_$item(")
            && (row_body.contains("_$field(") || row_body.contains("_$hfield("));
        let row_has_component = row_body.contains("_$createComponent(");

        let mut opts = vec![format!("key: {key_fn}")];
        if !used_item_accessor && !used_field_only {
            opts.push("raw: true".to_string());
        } else {
            opts.push("follow: true".to_string());
            if row_has_component || (row_body.contains("_$item(") && !used_field_only) {
                let rf = self.state.helper("_$rowFields");
                opts.push(format!("fields: {rf}()"));
            }
        }
        opts.push(format!("slot: {map_span_start}"));

        let map_fn_helper = self.state.helper("_$mapArray");
        let call = if !used_item_accessor && !used_field_only {
            let cb_params = match &idx_info {
                Some((idx_name, _)) => format!("({item_orig}, {idx_name})"),
                None => item_orig.clone(),
            };
            format!(
                "{map_fn_helper}({src_thunk}, {cb_params} => {row_body}, {{ {} }})",
                opts.join(", ")
            )
        } else {
            format!(
                "{map_fn_helper}({src_thunk}, ({cell_name}, {idx_param}, {item_orig}) => {row_body}, {{ {} }})",
                opts.join(", ")
            )
        };
        Ok(Some((call, false)))
    }

    fn emit_expr_key(&mut self, attr: &'a JSXAttribute<'a>) -> Result<String, &'static str> {
        match &attr.value {
            Some(JSXAttributeValue::ExpressionContainer(ec)) => {
                if let Some(e) = ec.expression.as_expression() {
                    self.emit_expr(e, false)
                } else {
                    Err("empty_key_expr")
                }
            }
            Some(JSXAttributeValue::StringLiteral(s)) => {
                let raw_s = s.value.as_str().ok_or("lone_surrogate")?;
                let d = decode_jsx_entities(raw_s).ok_or("unknown_jsx_entity")?;
                Ok(js_string_literal(&d))
            }
            _ => Err("invalid_key_attr"),
        }
    }

    // =========================================================================
    // Component & Control Flow Lowering
    // =========================================================================

    fn lower_component_element(
        &mut self,
        el: &'a JSXElement<'a>,
        parent_ns: Option<Namespace>,
        setup: &mut Vec<String>,
        is_hydrate_root: bool,
    ) -> Result<String, &'static str> {
        let comp_name =
            jsx_element_name_str(&el.opening_element.name).ok_or("jsx_namespaced_tag")?;

        // Check What control flow (`<Show>`, `<For>`, `<Switch>`)
        if let Some(cf) = self.analysis.control_flow_kind(&comp_name) {
            match cf {
                ControlFlowKind::Show => return self.lower_show(el, setup),
                ControlFlowKind::For => return self.lower_for(el, setup),
                ControlFlowKind::Switch => return self.lower_switch(el, setup),
                ControlFlowKind::Match => return Err("bare_match_outside_switch"),
            }
        }

        // Check `client:*` island directives
        if el.opening_element.attributes.iter().any(|item| {
            matches!(item, JSXAttributeItem::Attribute(a) if attr_raw_name(&a.name).starts_with("client:"))
        }) {
            return Err("island_directive");
        }

        // Check `isPlainFunctionComponent`
        let is_plain_fn = match &el.opening_element.name {
            JSXElementName::IdentifierReference(id) => {
                is_core_component(id.name.as_str())
                    || self
                        .symbol_of(id)
                        .is_some_and(|sid| self.analysis.plain_fn_components.contains(&sid))
            }
            _ => false,
        };
        if !is_plain_fn {
            self.state.class_components = true;
        }
        let is_module_import = match &el.opening_element.name {
            JSXElementName::IdentifierReference(id) => self
                .symbol_of(id)
                .is_some_and(|sid| self.semantic.scoping().symbol_flags(sid).is_import()),
            _ => false,
        };
        let holds_tag = !is_plain_fn && !is_module_import;
        if holds_tag {
            self.state.carries_fields = true;
        }

        // Handle `hydrate(<App ... />)` root vnode lowering
        if is_hydrate_root {
            let mut prop_memos = Vec::new();
            let props_code = self.lower_component_props(el, &mut prop_memos)?;
            let children_code = self.lower_component_children(el)?;
            let vnode_fn = self.state.helper(if holds_tag && self.state.hydratable {
                "_$hcomponentVNode"
            } else {
                "_$componentVNode"
            });
            let mut call = format!("{vnode_fn}({comp_name}, {props_code}, {children_code})");
            if !prop_memos.is_empty() {
                call = format!(
                    "(() => {{ const {}; return {call}; }})()",
                    prop_memos.join(", ")
                );
            }
            if self.state.hydratable {
                let outside = self.state.helper("_$outside");
                return Ok(format!("{outside}(() => {call})"));
            }
            return Ok(call);
        }

        // Check keyed component outside list
        let keyed_attr = if !self.analysis.row_key_elements.contains(&el.span.start) {
            element_has_key_attr(el)
        } else {
            None
        };

        let mut prop_memos = Vec::new();
        let props_code = self.lower_component_props(el, &mut prop_memos)?;
        let (children_code, has_children) = self.lower_component_children_with_flag(el)?;
        if has_children || props_code.starts_with("_$slots(") {
            self.state.needs_lazy_props = true;
        }

        let create_fn = self.state.helper("_$createComponent");
        let mut call = if self.state.hydratable {
            format!(
                "{create_fn}({comp_name}, {props_code}, {children_code}, {})",
                el.span.start
            )
        } else {
            format!("{create_fn}({comp_name}, {props_code}, {children_code})")
        };

        // Foreign namespace wrapper `_$inNs`
        if let Some(pns) = parent_ns {
            if pns.is_foreign() && !is_plain_fn {
                let ns_code = if pns == Namespace::Svg { 1 } else { 2 };
                let in_ns = self.state.helper("_$inNs");
                call = format!("{in_ns}({ns_code}, () => {call})");
            }
        }

        if !prop_memos.is_empty() {
            call = format!(
                "(() => {{ const {}; return {call}; }})()",
                prop_memos.join(", ")
            );
        }

        if let Some(ka) = keyed_attr {
            let key_str = self.lower_key_attr_value(ka)?;
            let keyed_fn = self.state.helper("_$keyed");
            call = format!("{keyed_fn}(() => {key_str}, () => {call})");
        }
        Ok(call)
    }

    fn lower_component_props(
        &mut self,
        el: &'a JSXElement<'a>,
        prop_memos: &mut Vec<String>,
    ) -> Result<String, &'static str> {
        let attrs = &el.opening_element.attributes;
        if attrs.is_empty() {
            return Ok("null".to_string());
        }
        let has_spread = attrs
            .iter()
            .any(|a| matches!(a, JSXAttributeItem::SpreadAttribute(_)));

        let mut slot_entries: Vec<String> = Vec::new();
        let mut parts: Vec<String> = Vec::new();
        let mut cur_props: Vec<String> = Vec::new();
        let mut cur_has_getter = false;

        let flush_part = |cur_props: &mut Vec<String>,
                          cur_has_getter: &mut bool,
                          parts: &mut Vec<String>,
                          has_spread: bool| {
            if !cur_props.is_empty() {
                if has_spread && *cur_has_getter {
                    parts.push(format!("{{ __proto__: null, {} }}", cur_props.join(", ")));
                } else {
                    parts.push(format!("{{ {} }}", cur_props.join(", ")));
                }
                cur_props.clear();
                *cur_has_getter = false;
            }
        };

        for item in attrs {
            match item {
                JSXAttributeItem::SpreadAttribute(sp) => {
                    flush_part(&mut cur_props, &mut cur_has_getter, &mut parts, true);
                    let code = self.emit_expr(&sp.argument, false)?;
                    parts.push(code);
                }
                JSXAttributeItem::Attribute(a) => {
                    let raw = attr_raw_name(&a.name);
                    if raw == "key" {
                        continue;
                    }
                    if raw.starts_with("bind:") || raw.contains('|') || raw.contains("__") {
                        return Err("component_bind_or_modifier");
                    }
                    let key_str = js_prop_key(&raw);
                    match &a.value {
                        None => {
                            cur_props.push(format!("{key_str}: true"));
                        }
                        Some(JSXAttributeValue::StringLiteral(s)) => {
                            let raw_s = s.value.as_str().ok_or("lone_surrogate")?;
                            let d = decode_jsx_entities(raw_s)
                                .ok_or("unknown_jsx_entity")?;
                            cur_props.push(format!("{key_str}: {}", js_string_literal(&d)));
                        }
                        Some(JSXAttributeValue::Element(child_el)) => {
                            let mut s = Vec::new();
                            let c = self.lower_jsx_element(child_el, None, &mut s, false, true)?;
                            let body = if s.is_empty() {
                                c
                            } else {
                                format_block_return(&s, &c)
                            };
                            slot_entries.push(format!("{key_str}: () => {body}"));
                        }
                        Some(JSXAttributeValue::Fragment(fr)) => {
                            let mut s = Vec::new();
                            let c = self.lower_jsx_fragment(fr, &mut s)?;
                            let body = if s.is_empty() {
                                c
                            } else {
                                format_block_return(&s, &c)
                            };
                            slot_entries.push(format!("{key_str}: () => {body}"));
                        }
                        Some(JSXAttributeValue::ExpressionContainer(ec)) => {
                            let Some(expr) = ec.expression.as_expression() else {
                                continue;
                            };
                            // Slot prop: expression yields JSX (e.g. `badge={<Badge value={0} />}`)
                            if expr_yields_jsx(expr) {
                                let code = self.emit_expr(expr, false)?;
                                slot_entries.push(format!("{key_str}: () => {code}"));
                                continue;
                            }
                            let is_live = self.rcx().is_live_prop_value(&raw, expr);
                            let reads_hook = is_live && self.rcx().reads_hook_value(expr);
                            let code = self.emit_expr(expr, true)?;
                            if is_live {
                                cur_has_getter = true;
                                if reads_hook {
                                    let memo_name = self.state.unique_name("_prop$");
                                    let lazy_fn = self.state.helper("_$lazyMemo");
                                    prop_memos.push(format!("{memo_name} = {lazy_fn}(() => {code})"));
                                    cur_props.push(format!(
                                        "get {key_str}() {{ return {memo_name}(); }}"
                                    ));
                                } else {
                                    cur_props.push(format!("get {key_str}() {{ return {code}; }}"));
                                }
                            } else {
                                cur_props.push(format!("{key_str}: {code}"));
                            }
                        }
                    }
                }
            }
        }

        let base_obj = if has_spread {
            flush_part(&mut cur_props, &mut cur_has_getter, &mut parts, true);
            if parts.is_empty() {
                "null".to_string()
            } else {
                let merge = self.state.helper("_$merge");
                format!("{merge}({})", parts.join(", "))
            }
        } else if cur_props.is_empty() {
            "null".to_string()
        } else if cur_has_getter {
            let marked = self.state.helper("_$marked");
            format!("{marked}({{ {} }})", cur_props.join(", "))
        } else {
            format!("{{ {} }}", cur_props.join(", "))
        };

        if !slot_entries.is_empty() {
            let slots_fn = self.state.helper("_$slots");
            self.state.needs_lazy_props = true;
            return Ok(format!(
                "{slots_fn}({base_obj}, {{ {} }})",
                slot_entries.join(", ")
            ));
        }
        Ok(base_obj)
    }

    fn lower_component_children(&mut self, el: &'a JSXElement<'a>) -> Result<String, &'static str> {
        let (code, _) = self.lower_component_children_with_flag(el)?;
        Ok(code)
    }

    fn lower_component_children_with_flag(
        &mut self,
        el: &'a JSXElement<'a>,
    ) -> Result<(String, bool), &'static str> {
        let mut flat: Vec<LayoutSlotKind<'a>> = Vec::new();
        for ch in &el.children {
            match ch {
                JSXChild::Text(t) => {
                    let norm = normalize_jsx_text(t.value.as_str()).ok_or("unknown_jsx_entity")?;
                    if !norm.is_empty() {
                        if let Some(LayoutSlotKind::Text(prev)) = flat.last_mut() {
                            prev.push_str(&norm);
                        } else {
                            flat.push(LayoutSlotKind::Text(norm));
                        }
                    }
                }
                JSXChild::Element(ce) => {
                    if is_component_element(ce) {
                        flat.push(LayoutSlotKind::Dynamic(DynamicChild::Component(ce)));
                    } else {
                        flat.push(LayoutSlotKind::Element(ce));
                    }
                }
                JSXChild::Fragment(_) => return Err("fragment_in_component_children"),
                JSXChild::ExpressionContainer(ec) => {
                    if let Some(e) = ec.expression.as_expression() {
                        flat.push(LayoutSlotKind::Dynamic(DynamicChild::Expr(e)));
                    }
                }
                JSXChild::Spread(_) => return Err("jsx_spread_child"),
            }
        }

        if flat.is_empty() {
            return Ok(("[]".to_string(), false));
        }
        // Text-only children: `["Add one"]` (not deferred, still sets needsLazyProps!)
        if flat.iter().all(|s| matches!(s, LayoutSlotKind::Text(_))) {
            let items: Vec<String> = flat
                .iter()
                .map(|s| match s {
                    LayoutSlotKind::Text(t) => js_string_literal(t),
                    _ => unreachable!(),
                })
                .collect();
            return Ok((format!("[{}]", items.join(", ")), true));
        }

        // Deferred children factory `() => { ...; return [...]; }`
        if self.state.hydratable {
            let members = self.state.helper("_$members");
            let member_fn = self.state.helper("_$member");
            let mut body_stmts = Vec::new();
            let mut vars = Vec::new();
            for (i, slot) in flat.iter().enumerate() {
                match slot {
                    LayoutSlotKind::Text(t) => {
                        let m = self.state.unique_name("_m$");
                        body_stmts.push(format!(
                            "const {m} = {member_fn}({}, {i});",
                            js_string_literal(t)
                        ));
                        vars.push(m);
                    }
                    LayoutSlotKind::Element(ce) => {
                        let el_expr = self.lower_jsx_element(ce, None, &mut body_stmts, false, true)?;
                        vars.push(el_expr);
                    }
                    LayoutSlotKind::Dynamic(DynamicChild::Component(ce)) => {
                        let m = self.state.unique_name("_m$");
                        let c_expr = self.lower_component_element(ce, None, &mut body_stmts, false)?;
                        body_stmts.push(format!("const {m} = {c_expr};"));
                        vars.push(m);
                    }
                    LayoutSlotKind::Dynamic(DynamicChild::Expr(e)) => {
                        let m = self.state.unique_name("_m$");
                        let val = self.lower_array_expr_child(e, &mut body_stmts)?;
                        body_stmts.push(format!("const {m} = {member_fn}({val}, {i});"));
                        vars.push(m);
                    }
                    _ => return Err("complex_component_child"),
                }
            }
            let mode = if flat.len() > 1 { 2 } else { 1 };
            let ret = format!("[{}]", vars.join(", "));
            let body = format_block_return(&body_stmts, &ret);
            return Ok((format!("() => {members}(() => {body}, {mode})"), true));
        }

        let mut body_stmts = Vec::new();
        let mut items = Vec::with_capacity(flat.len());
        for slot in &flat {
            match slot {
                LayoutSlotKind::Text(t) => items.push(js_string_literal(t)),
                LayoutSlotKind::Element(ce) => {
                    items.push(self.lower_jsx_element(ce, None, &mut body_stmts, false, true)?);
                }
                LayoutSlotKind::Dynamic(DynamicChild::Component(ce)) => {
                    items.push(self.lower_component_element(ce, None, &mut body_stmts, false)?);
                }
                LayoutSlotKind::Dynamic(DynamicChild::Expr(e)) => {
                    items.push(self.lower_array_expr_child(e, &mut body_stmts)?);
                }
                _ => return Err("complex_component_child"),
            }
        }
        let arr = format!("[{}]", items.join(", "));
        if body_stmts.is_empty() {
            Ok((format!("() => {arr}"), true))
        } else {
            Ok((format!("() => {}", format_block_return(&body_stmts, &arr)), true))
        }
    }

    fn lower_array_expr_child(
        &mut self,
        expr: &'a Expression<'a>,
        stmts: &mut Vec<String>,
    ) -> Result<String, &'static str> {
        if let Some((param, key)) = self.rcx().extract_placed_prop(expr) {
            let place = self.state.helper("_$place");
            return Ok(if self.state.hydratable {
                format!("{place}({param}, {}, 1)", js_string_literal(&key))
            } else {
                format!("{place}({param}, {})", js_string_literal(&key))
            });
        }
        if let Some((map_code, _)) = self.try_lower_map_expr(expr, stmts)? {
            return Ok(map_code);
        }
        if self.rcx().is_potentially_reactive(expr) {
            let (body, _) = self.lower_reactive_child_expr(expr, stmts)?;
            return Ok(format!("() => {body}"));
        }
        self.emit_expr(expr, false)
    }

    fn lower_jsx_fragment(
        &mut self,
        fr: &'a JSXFragment<'a>,
        setup: &mut Vec<String>,
    ) -> Result<String, &'static str> {
        let mut items = Vec::new();
        let mut all_plain_host_elements = true;
        for ch in &fr.children {
            match ch {
                JSXChild::Text(t) => {
                    let norm = normalize_jsx_text(t.value.as_str()).ok_or("unknown_jsx_entity")?;
                    if !norm.is_empty() {
                        all_plain_host_elements = false;
                        items.push(js_string_literal(&norm));
                    }
                }
                JSXChild::Element(ce) => {
                    if is_component_element(ce) {
                        all_plain_host_elements = false;
                    }
                    items.push(self.lower_jsx_element(ce, None, setup, false, true)?);
                }
                JSXChild::Fragment(inner) => {
                    all_plain_host_elements = false;
                    items.push(self.lower_jsx_fragment(inner, setup)?);
                }
                JSXChild::ExpressionContainer(ec) => {
                    if let Some(e) = ec.expression.as_expression() {
                        all_plain_host_elements = false;
                        items.push(self.lower_array_expr_child(e, setup)?);
                    }
                }
                JSXChild::Spread(_) => return Err("jsx_spread_child"),
            }
        }
        if items.is_empty() {
            Ok("null".to_string())
        } else if items.len() == 1 {
            Ok(items.into_iter().next().unwrap())
        } else if self.state.hydratable && !all_plain_host_elements {
            // Hydratable multi-child fragment with components/expressions -> bail to Babel for `_$members`
            Err("hydratable_multi_fragment")
        } else {
            Ok(format!("[{}]", items.join(", ")))
        }
    }

    fn lower_show(
        &mut self,
        el: &'a JSXElement<'a>,
        setup: &mut Vec<String>,
    ) -> Result<String, &'static str> {
        let mut when_expr: Option<&'a Expression<'a>> = None;
        let mut fallback_val: Option<&'a JSXAttributeValue<'a>> = None;
        for item in &el.opening_element.attributes {
            match item {
                JSXAttributeItem::SpreadAttribute(_) => return Err("show_spread"),
                JSXAttributeItem::Attribute(a) => match attr_raw_name(&a.name).as_str() {
                    "when" => {
                        if let Some(JSXAttributeValue::ExpressionContainer(ec)) = &a.value {
                            when_expr = ec.expression.as_expression();
                        } else {
                            return Err("show_non_expr_when");
                        }
                    }
                    "fallback" => fallback_val = a.value.as_ref(),
                    "key" => {}
                    _ => return Err("show_extra_attr"),
                },
            }
        }
        let Some(when) = when_expr else {
            return Err("show_missing_when");
        };
        // Check if single render-fn child
        let non_empty_children: Vec<&JSXChild<'a>> = el
            .children
            .iter()
            .filter(|c| match c {
                JSXChild::Text(t) => normalize_jsx_text(t.value.as_str()).is_some_and(|s| !s.is_empty()),
                JSXChild::ExpressionContainer(ec) => !matches!(ec.expression, JSXExpression::EmptyExpression(_)),
                _ => true,
            })
            .collect();
        if non_empty_children.len() == 1 {
            if let JSXChild::ExpressionContainer(ec) = non_empty_children[0] {
                if matches!(
                    ec.expression.as_expression().map(unwrap_parens),
                    Some(Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_))
                ) {
                    return Err("show_render_fn");
                }
            }
        }
        if self.state.hydratable {
            return Err("hydratable_show");
        }

        let cond_code = self.build_when_code(when)?;
        let c_var = self.state.unique_name("_c$");
        let memo_fn = self.state.helper("_$memo");
        setup.push(format!("const {c_var} = {memo_fn}(() => !!({cond_code}));"));

        let mut cons_setup = Vec::new();
        let cons_expr = self.lower_child_list_expr(&non_empty_children, &mut cons_setup)?;
        let cons = if cons_setup.is_empty() {
            cons_expr
        } else {
            format!("(() => {})()", format_block_return(&cons_setup, &cons_expr))
        };

        let alt = match fallback_val {
            None => "null".to_string(),
            Some(JSXAttributeValue::StringLiteral(s)) => {
                let raw_s = s.value.as_str().ok_or("lone_surrogate")?;
                let d = decode_jsx_entities(raw_s).ok_or("unknown_jsx_entity")?;
                js_string_literal(&d)
            }
            Some(JSXAttributeValue::Element(fe)) => {
                let mut s = Vec::new();
                let r = self.lower_jsx_element(fe, None, &mut s, false, true)?;
                if s.is_empty() {
                    r
                } else {
                    format!("(() => {})()", format_block_return(&s, &r))
                }
            }
            Some(JSXAttributeValue::ExpressionContainer(ec)) => {
                if let Some(e) = ec.expression.as_expression() {
                    self.emit_expr(e, false)?
                } else {
                    "null".to_string()
                }
            }
            Some(JSXAttributeValue::Fragment(fr)) => {
                let mut s = Vec::new();
                let r = self.lower_jsx_fragment(fr, &mut s)?;
                if s.is_empty() {
                    r
                } else {
                    format!("(() => {})()", format_block_return(&s, &r))
                }
            }
        };

        Ok(format!("() => {c_var}() ? {cons} : {alt}"))
    }

    fn lower_for(
        &mut self,
        el: &'a JSXElement<'a>,
        _setup: &mut Vec<String>,
    ) -> Result<String, &'static str> {
        // `<For>` has fallback / mapArray semantics: handle basic `<For each={...}>{(item) => ...}</For>` without fallback, bail on fallback/complex
        let mut each_expr: Option<&'a Expression<'a>> = None;
        let mut key_expr: Option<&'a Expression<'a>> = None;
        for item in &el.opening_element.attributes {
            match item {
                JSXAttributeItem::SpreadAttribute(_) => return Err("for_spread"),
                JSXAttributeItem::Attribute(a) => match attr_raw_name(&a.name).as_str() {
                    "each" => {
                        if let Some(JSXAttributeValue::ExpressionContainer(ec)) = &a.value {
                            each_expr = ec.expression.as_expression();
                        } else {
                            return Err("for_non_expr_each");
                        }
                    }
                    "key" => {
                        if let Some(JSXAttributeValue::ExpressionContainer(ec)) = &a.value {
                            key_expr = ec.expression.as_expression();
                        }
                    }
                    "fallback" => return Err("for_fallback"),
                    _ => return Err("for_extra_attr"),
                },
            }
        }
        let Some(each) = each_expr else {
            return Err("for_missing_each");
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
            return Err("for_children");
        }
        let JSXChild::ExpressionContainer(ec) = non_empty[0] else {
            return Err("for_child_not_fn");
        };
        let Some(fn_expr) = ec.expression.as_expression() else {
            return Err("for_child_empty");
        };

        self.state.needs_general_map_array = true;
        let map_fn = self.state.helper("_$mapArray");
        let each_code = self.emit_expr(each, false)?;
        let each_arg = if matches!(unwrap_parens(each), Expression::Identifier(_) | Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)) {
            each_code
        } else {
            format!("() => {each_code}")
        };
        let fn_code = self.emit_expr(fn_expr, false)?;
        if let Some(k) = key_expr {
            let k_code = self.emit_expr(k, false)?;
            Ok(format!(
                "{map_fn}({each_arg}, {fn_code}, {{ key: {k_code}, slot: {} }})",
                el.span.start
            ))
        } else {
            Ok(format!(
                "{map_fn}({each_arg}, {fn_code}, {{ slot: {} }})",
                el.span.start
            ))
        }
    }

    fn lower_switch(
        &mut self,
        _el: &'a JSXElement<'a>,
        _setup: &mut Vec<String>,
    ) -> Result<String, &'static str> {
        // Rare control flow; bail cleanly to Babel for exact validation + memoized arm indexing
        Err("switch_control_flow")
    }

    fn lower_child_list_expr(
        &mut self,
        children: &[&'a JSXChild<'a>],
        setup: &mut Vec<String>,
    ) -> Result<String, &'static str> {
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
                    items.push(self.lower_jsx_element(ce, None, setup, false, true)?);
                }
                JSXChild::Fragment(fr) => {
                    items.push(self.lower_jsx_fragment(fr, setup)?);
                }
                JSXChild::ExpressionContainer(ec) => {
                    if let Some(e) = ec.expression.as_expression() {
                        items.push(self.lower_array_expr_child(e, setup)?);
                    }
                }
                JSXChild::Spread(_) => return Err("jsx_spread_child"),
            }
        }
        if items.is_empty() {
            Ok("null".to_string())
        } else if items.len() == 1 {
            Ok(items.into_iter().next().unwrap())
        } else {
            Ok(format!("[{}]", items.join(", ")))
        }
    }

    fn build_when_code(&mut self, expr: &'a Expression<'a>) -> Result<String, &'static str> {
        let inner = unwrap_parens(expr);
        if let Expression::Identifier(id) = inner {
            if self.rcx().is_local_signal_ident(id) {
                return Ok(format!("{}()", id.name.as_str()));
            }
            let code = self.emit_expr(inner, false)?;
            if self.rcx().is_destructured_prop_ident(id) || self.rcx().is_imported_ident(id) {
                return Ok(format!("typeof {code} === \"function\" ? {code}() : {code}"));
            }
            return Ok(code);
        }
        self.emit_expr(inner, true)
    }
}

fn element_writes_content(el: &JSXElement<'_>) -> bool {
    el.opening_element.attributes.iter().any(|item| {
        matches!(item, JSXAttributeItem::Attribute(a) if is_inner_html_prop(&attr_raw_name(&a.name)))
    })
}

fn hydratable_marker_flag(marker: ChildMarker) -> u8 {
    match marker {
        ChildMarker::OnlyChild => 3,
        ChildMarker::Append => 2,
        ChildMarker::Placeholder(_) => 1,
        ChildMarker::BeforeNode(_) => 0,
    }
}

fn dom_marker_expr_opt(
    el_id: &str,
    marker: ChildMarker,
    idx_vars: &FxHashMap<usize, String>,
) -> Option<String> {
    match marker {
        ChildMarker::OnlyChild => None,
        ChildMarker::Append => Some("null".to_string()),
        ChildMarker::BeforeNode(idx) | ChildMarker::Placeholder(idx) => {
            if let Some(v) = idx_vars.get(&idx) {
                Some(v.clone())
            } else {
                Some(build_child_access(el_id, idx))
            }
        }
    }
}

fn dom_marker_expr_required(
    el_id: &str,
    marker: ChildMarker,
    idx_vars: &FxHashMap<usize, String>,
) -> String {
    match dom_marker_expr_opt(el_id, marker, idx_vars) {
        Some(m) => m,
        None => "void 0".to_string(),
    }
}

fn build_child_access(el_id: &str, index: usize) -> String {
    let mut s = format!("{el_id}.firstChild");
    for _ in 0..index {
        s.push_str(".nextSibling");
    }
    s
}

fn build_sibling_access(prev_var: &str, delta: usize) -> String {
    let mut s = prev_var.to_string();
    for _ in 0..delta {
        s.push_str(".nextSibling");
    }
    s
}

fn format_block_return(stmts: &[String], ret_expr: &str) -> String {
    let mut out = String::from("{\n");
    for s in stmts {
        out.push_str("  ");
        out.push_str(s);
        out.push('\n');
    }
    out.push_str("  return ");
    out.push_str(ret_expr);
    out.push_str(";\n}");
    out
}

fn format_member_access(key: &str) -> String {
    let valid_ident = !key.is_empty()
        && (key.as_bytes()[0].is_ascii_alphabetic()
            || key.starts_with('_')
            || key.starts_with('$'));
    if valid_ident
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'$')
    {
        format!(".{key}")
    } else {
        format!("[{}]", js_string_literal(key))
    }
}

fn byte_to_line_col(source: &str, byte_off: usize) -> (u32, u32) {
    let prefix = &source[..byte_off.min(source.len())];
    let line = prefix.bytes().filter(|&b| b == b'\n').count() as u32 + 1;
    let last_nl = prefix.rfind('\n').map(|i| i + 1).unwrap_or(0);
    let col = prefix[last_nl..].encode_utf16().count() as u32;
    (line, col)
}
