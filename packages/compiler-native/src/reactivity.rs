//! Reactivity classification, plain-read detection, row-field extraction,
//! and branch condition analysis matching `babel/reactivity.js` & `babel/dom.js`.

use oxc_ast::ast::*;
use oxc_semantic::Scoping;
use oxc_syntax::symbol::SymbolId;

use crate::analysis::AnalysisResult;
use crate::tables::*;

#[derive(Debug, Clone)]
pub struct RowContext {
    pub item_symbol: SymbolId,
    pub item_orig_name: String,
    pub cell_name: String,
    pub index_symbol: Option<SymbolId>,
    /// True when the row's `key` is the bare `item` identifier itself (`key={item}`):
    /// then `item` is constant for the row's lifetime (`raw: true`, no `_$item`).
    pub key_is_whole_item: bool,
    /// Static property name of `item.<key_prop>` if the row's `key` is a single direct property read.
    /// Reads of `item.<key_prop>` are constant for the lifetime of the row!
    pub key_prop: Option<String>,
}

pub struct ReactCtx<'a> {
    pub scoping: &'a Scoping,
    pub analysis: &'a AnalysisResult,
    pub row: Option<&'a RowContext>,
}

impl<'a> ReactCtx<'a> {
    pub fn symbol_of(&self, id: &IdentifierReference<'_>) -> Option<SymbolId> {
        id.reference_id
            .get()
            .and_then(|rid| self.scoping.get_reference(rid).symbol_id())
    }

    pub fn is_local_signal_ident(&self, id: &IdentifierReference<'_>) -> bool {
        if let Some(sid) = self.symbol_of(id) {
            self.analysis.signal_symbols.contains(&sid)
        } else {
            false
        }
    }

    pub fn is_props_ident(&self, id: &IdentifierReference<'_>) -> bool {
        self.symbol_of(id)
            .is_some_and(|sid| self.analysis.props_param_symbols.contains(&sid))
    }

    pub fn is_destructured_prop_ident(&self, id: &IdentifierReference<'_>) -> bool {
        self.symbol_of(id)
            .is_some_and(|sid| self.analysis.destructured_prop_bindings.contains_key(&sid))
    }

    pub fn is_prop_alias_ident(&self, id: &IdentifierReference<'_>) -> bool {
        self.symbol_of(id)
            .is_some_and(|sid| self.analysis.prop_alias_bindings.contains_key(&sid))
    }

    pub fn is_hook_result_ident(&self, id: &IdentifierReference<'_>) -> bool {
        self.symbol_of(id)
            .is_some_and(|sid| self.analysis.hook_result_symbols.contains(&sid))
    }

    /// Exact port of `reactivity.js:isHookResultRead`: walks `.object` through member
    /// and optional member expressions to root identifier and checks `hook_result_symbols`.
    pub fn is_hook_result_read(&self, expr: &Expression<'_>) -> bool {
        let mut cur = unwrap_parens(expr);
        loop {
            match cur {
                Expression::StaticMemberExpression(m) => cur = unwrap_parens(&m.object),
                Expression::ComputedMemberExpression(m) => cur = unwrap_parens(&m.object),
                Expression::ChainExpression(c) => match &c.expression {
                    ChainElement::StaticMemberExpression(m) => cur = unwrap_parens(&m.object),
                    ChainElement::ComputedMemberExpression(m) => cur = unwrap_parens(&m.object),
                    _ => return false,
                },
                Expression::Identifier(id) => return self.is_hook_result_ident(id),
                _ => return false,
            }
        }
    }

    /// Exact port of `dom.js:2082` (`readsHookValue`): whether `expr` reads a field or
    /// calls a method off a hook result outside nested functions.
    pub fn reads_hook_value(&self, expr: &Expression<'_>) -> bool {
        match unwrap_parens(expr) {
            Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_) => false,
            e @ (Expression::StaticMemberExpression(_) | Expression::ComputedMemberExpression(_)) => {
                if self.is_hook_result_read(e) {
                    return true;
                }
                match e {
                    Expression::StaticMemberExpression(m) => self.reads_hook_value(&m.object),
                    Expression::ComputedMemberExpression(m) => {
                        self.reads_hook_value(&m.object) || self.reads_hook_value(&m.expression)
                    }
                    _ => false,
                }
            }
            Expression::ChainExpression(c) => match &c.expression {
                ChainElement::StaticMemberExpression(m) => {
                    self.is_hook_result_read(expr) || self.reads_hook_value(&m.object)
                }
                ChainElement::ComputedMemberExpression(m) => {
                    self.is_hook_result_read(expr)
                        || self.reads_hook_value(&m.object)
                        || self.reads_hook_value(&m.expression)
                }
                ChainElement::CallExpression(call) => {
                    self.is_hook_result_read(&call.callee)
                        || self.reads_hook_value(&call.callee)
                        || call
                            .arguments
                            .iter()
                            .any(|a| a.as_expression().is_some_and(|e| self.reads_hook_value(e)))
                }
                _ => false,
            },
            Expression::CallExpression(call) => {
                if self.is_hook_result_read(&call.callee) {
                    return true;
                }
                self.reads_hook_value(&call.callee)
                    || call.arguments.iter().any(|a| match a {
                        Argument::SpreadElement(s) => self.reads_hook_value(&s.argument),
                        _ => a.as_expression().is_some_and(|e| self.reads_hook_value(e)),
                    })
            }
            Expression::UnaryExpression(u) => self.reads_hook_value(&u.argument),
            Expression::BinaryExpression(b) => {
                self.reads_hook_value(&b.left) || self.reads_hook_value(&b.right)
            }
            Expression::LogicalExpression(l) => {
                self.reads_hook_value(&l.left) || self.reads_hook_value(&l.right)
            }
            Expression::ConditionalExpression(c) => {
                self.reads_hook_value(&c.test)
                    || self.reads_hook_value(&c.consequent)
                    || self.reads_hook_value(&c.alternate)
            }
            Expression::TemplateLiteral(t) => {
                t.expressions.iter().any(|e| self.reads_hook_value(e))
            }
            Expression::ArrayExpression(a) => a.elements.iter().any(|el| match el {
                ArrayExpressionElement::SpreadElement(s) => self.reads_hook_value(&s.argument),
                _ => el.as_expression().is_some_and(|e| self.reads_hook_value(e)),
            }),
            Expression::ObjectExpression(o) => o.properties.iter().any(|p| match p {
                ObjectPropertyKind::ObjectProperty(prop) => {
                    self.reads_hook_value(&prop.value)
                        || prop
                            .key
                            .as_expression()
                            .is_some_and(|e| self.reads_hook_value(e))
                }
                ObjectPropertyKind::SpreadProperty(s) => self.reads_hook_value(&s.argument),
                ObjectPropertyKind::MethodProperty(_) => false,
            }),
            Expression::NewExpression(n) => {
                self.reads_hook_value(&n.callee)
                    || n.arguments
                        .iter()
                        .any(|a| a.as_expression().is_some_and(|e| self.reads_hook_value(e)))
            }
            Expression::SequenceExpression(s) => {
                s.expressions.iter().any(|e| self.reads_hook_value(e))
            }
            _ => false,
        }
    }

    /// Exact port of `dom.js:339-354` (`liveSpread`): determines whether a host element
    /// JSX spread `{...arg}` uses `_$spreads` (reactive) vs `_$spread` (once).
    pub fn is_live_spread(&self, arg: &Expression<'_>) -> bool {
        let inner = unwrap_parens(arg);
        if matches!(inner, Expression::Identifier(_)) {
            return false;
        }
        if let Expression::CallExpression(call) = inner {
            if !call.arguments.is_empty() {
                let is_hook_method = matches!(
                    &call.callee,
                    Expression::StaticMemberExpression(m)
                        if matches!(&m.object, Expression::Identifier(_))
                            && self.is_hook_result_read(&call.callee)
                );
                let callee_live = !is_hook_method && self.is_potentially_reactive(&call.callee);
                let args_live = call.arguments.iter().any(|a| match a {
                    Argument::SpreadElement(s) => self.is_potentially_reactive(&s.argument),
                    _ => a
                        .as_expression()
                        .is_some_and(|e| self.is_potentially_reactive(e)),
                });
                return callee_live || args_live;
            }
        }
        self.is_potentially_reactive(inner)
    }

    pub fn is_row_item_ident(&self, id: &IdentifierReference<'_>) -> bool {
        if let Some(row) = self.row {
            !row.key_is_whole_item && self.symbol_of(id) == Some(row.item_symbol)
        } else {
            false
        }
    }

    pub fn is_static_const_ident(&self, id: &IdentifierReference<'_>) -> bool {
        self.symbol_of(id)
            .is_some_and(|sid| self.analysis.static_const_symbols.contains(&sid))
    }

    pub fn is_imported_ident(&self, id: &IdentifierReference<'_>) -> bool {
        if let Some(sid) = self.symbol_of(id) {
            self.analysis.imported_symbols.contains(&sid)
        } else {
            false
        }
    }

    /// Exact port of `reactivity.js:isPotentiallyReactive`.
    pub fn is_potentially_reactive(&self, expr: &Expression<'_>) -> bool {
        match expr {
            Expression::ParenthesizedExpression(p) => self.is_potentially_reactive(&p.expression),
            Expression::TSAsExpression(e) => self.is_potentially_reactive(&e.expression),
            Expression::TSSatisfiesExpression(e) => self.is_potentially_reactive(&e.expression),
            Expression::TSNonNullExpression(e) => self.is_potentially_reactive(&e.expression),

            Expression::StringLiteral(_)
            | Expression::NumericLiteral(_)
            | Expression::BooleanLiteral(_)
            | Expression::NullLiteral(_)
            | Expression::BigIntLiteral(_)
            | Expression::RegExpLiteral(_)
            | Expression::ArrowFunctionExpression(_)
            | Expression::FunctionExpression(_) => false,

            Expression::Identifier(id) => {
                if id.name.as_str() == "undefined" {
                    return false;
                }
                self.is_local_signal_ident(id)
                    || self.is_destructured_prop_ident(id)
                    || self.is_prop_alias_ident(id)
                    || self.is_row_item_ident(id)
                    || self.is_imported_ident(id)
            }

            Expression::StaticMemberExpression(m) => {
                if let Expression::Identifier(obj_id) = &m.object {
                    if let Some(row) = self.row {
                        if self.symbol_of(obj_id) == Some(row.item_symbol)
                            && row.key_prop.as_deref() == Some(m.property.name.as_str())
                        {
                            return false;
                        }
                    }
                    if self.is_props_ident(obj_id) || self.is_hook_result_ident(obj_id) {
                        return true;
                    }
                    if self.is_static_const_ident(obj_id) {
                        return false;
                    }
                    if is_safe_global_object(obj_id.name.as_str())
                        && self.symbol_of(obj_id).is_none()
                    {
                        return false;
                    }
                }
                if self.is_hook_result_read(expr) {
                    return true;
                }
                self.is_potentially_reactive(&m.object)
            }

            Expression::ComputedMemberExpression(m) => {
                if let Expression::Identifier(obj_id) = &m.object {
                    if self.is_props_ident(obj_id) || self.is_hook_result_ident(obj_id) {
                        return true;
                    }
                }
                if self.is_hook_result_read(expr) {
                    return true;
                }
                self.is_potentially_reactive(&m.object)
                    || self.is_potentially_reactive(&m.expression)
            }

            Expression::ChainExpression(c) => match &c.expression {
                ChainElement::CallExpression(call) => self.is_call_reactive(call),
                ChainElement::StaticMemberExpression(m) => {
                    if let Expression::Identifier(obj_id) = &m.object {
                        if self.is_props_ident(obj_id) || self.is_hook_result_ident(obj_id) {
                            return true;
                        }
                        if self.is_static_const_ident(obj_id) {
                            return false;
                        }
                    }
                    if self.is_hook_result_read(expr) {
                        return true;
                    }
                    self.is_potentially_reactive(&m.object)
                }
                ChainElement::ComputedMemberExpression(m) => {
                    if self.is_hook_result_read(expr) {
                        return true;
                    }
                    self.is_potentially_reactive(&m.object)
                        || self.is_potentially_reactive(&m.expression)
                }
                _ => true,
            },

            Expression::CallExpression(call) => self.is_call_reactive(call),

            Expression::UnaryExpression(u) => self.is_potentially_reactive(&u.argument),
            Expression::BinaryExpression(b) => {
                self.is_potentially_reactive(&b.left) || self.is_potentially_reactive(&b.right)
            }
            Expression::LogicalExpression(l) => {
                self.is_potentially_reactive(&l.left) || self.is_potentially_reactive(&l.right)
            }
            Expression::ConditionalExpression(c) => {
                self.is_potentially_reactive(&c.test)
                    || self.is_potentially_reactive(&c.consequent)
                    || self.is_potentially_reactive(&c.alternate)
            }
            Expression::TemplateLiteral(t) => t
                .expressions
                .iter()
                .any(|e| self.is_potentially_reactive(e)),
            Expression::ArrayExpression(a) => a.elements.iter().any(|el| match el {
                ArrayExpressionElement::SpreadElement(s) => {
                    self.is_potentially_reactive(&s.argument)
                }
                _ => el
                    .as_expression()
                    .is_some_and(|e| self.is_potentially_reactive(e)),
            }),
            Expression::ObjectExpression(o) => o.properties.iter().any(|p| match p {
                ObjectPropertyKind::ObjectProperty(prop) => {
                    self.is_potentially_reactive(&prop.value)
                        || prop
                            .key
                            .as_expression()
                            .is_some_and(|e| self.is_potentially_reactive(e))
                }
                ObjectPropertyKind::MethodProperty(_) => false,
                ObjectPropertyKind::SpreadProperty(_) => true,
            }),
            Expression::NewExpression(n) => {
                self.is_potentially_reactive(&n.callee)
                    || n.arguments
                        .iter()
                        .any(|a| a.as_expression().is_some_and(|e| self.is_potentially_reactive(e)))
            }
            Expression::TaggedTemplateExpression(_) => true,
            Expression::JSXElement(_) | Expression::JSXFragment(_) => false,
            _ => true,
        }
    }

    fn is_call_reactive(&self, call: &CallExpression<'_>) -> bool {
        // Check callee
        match &call.callee {
            Expression::Identifier(id) => {
                let name = id.name.as_str();
                if self.is_local_signal_ident(id)
                    || self.is_destructured_prop_ident(id)
                    || self.is_row_item_ident(id)
                {
                    return true;
                }
                if is_safe_global_object(name) && self.symbol_of(id).is_none() {
                    return call.arguments.iter().any(|a| {
                        a.as_expression()
                            .is_some_and(|e| self.is_potentially_reactive(e))
                    });
                }
                if self.is_imported_ident(id) {
                    return true;
                }
                if call.arguments.is_empty() {
                    return true;
                }
                // Any call to local/unknown function -> conservatively reactive (matches resolveCallees)
                true
            }
            Expression::StaticMemberExpression(m) => {
                let method = m.property.name.as_str();
                // `Math.min(100, props.value)` -> reactive iff args are reactive
                if let Expression::Identifier(obj_id) = &m.object {
                    if is_safe_global_object(obj_id.name.as_str())
                        && self.symbol_of(obj_id).is_none()
                    {
                        return call.arguments.iter().any(|a| {
                            a.as_expression()
                                .is_some_and(|e| self.is_potentially_reactive(e))
                        });
                    }
                }
                if self.is_potentially_reactive(&m.object) {
                    return true;
                }
                if call.arguments.is_empty() {
                    if !is_pure_builtin_method(method) {
                        return true;
                    }
                    return false;
                }
                // Non-0-arg method call on non-reactive object:
                // Note: in Babel (`c0000.jsx`), `ITEMS.map(i => i.text).join(', ')` IS reactive
                // because `map` takes a callback and `resolveCallees` treats higher-order array methods
                // as potentially reading signals!
                if matches!(
                    method,
                    "map"
                        | "filter"
                        | "reduce"
                        | "reduceRight"
                        | "find"
                        | "findIndex"
                        | "some"
                        | "every"
                        | "flatMap"
                        | "sort"
                        | "forEach"
                ) {
                    return true;
                }
                if is_pure_builtin_method(method) {
                    return call.arguments.iter().any(|a| {
                        a.as_expression()
                            .is_some_and(|e| self.is_potentially_reactive(e))
                    });
                }
                true
            }
            _ => true,
        }
    }

    /// Exact port of `dom.js:isLivePropValue`: non-ref, non-ident, non-literal, non-fn, non-JSX,
    /// potentially reactive. Template literals with expressions ARE live!
    pub fn is_live_prop_value(&self, attr_name: &str, expr: &Expression<'_>) -> bool {
        if attr_name == "ref" {
            return false;
        }
        let inner = unwrap_parens(expr);
        match inner {
            Expression::Identifier(id) => {
                // Destructured props, prop aliases, and keyed row items become member/call reads -> live!
                self.is_destructured_prop_ident(id)
                    || self.is_prop_alias_ident(id)
                    || self.is_row_item_ident(id)
            }
            Expression::StringLiteral(_)
            | Expression::NumericLiteral(_)
            | Expression::BooleanLiteral(_)
            | Expression::NullLiteral(_)
            | Expression::BigIntLiteral(_)
            | Expression::ArrowFunctionExpression(_)
            | Expression::FunctionExpression(_)
            | Expression::JSXElement(_)
            | Expression::JSXFragment(_) => false,
            Expression::TemplateLiteral(t) if t.expressions.is_empty() => false,
            _ => self.is_potentially_reactive(inner),
        }
    }

    /// Exact port of `dom.js:2046-2078` (`isPlainRead`):
    /// names, member reads, literals, and operators over them: NO calls (except compiler `_$item`),
    /// no `new`, no assignment, no JSX, no function.
    pub fn is_plain_read(&self, expr: &Expression<'_>) -> bool {
        let inner = unwrap_parens(expr);
        match inner {
            Expression::Identifier(_)
            | Expression::StringLiteral(_)
            | Expression::NumericLiteral(_)
            | Expression::BooleanLiteral(_)
            | Expression::NullLiteral(_)
            | Expression::BigIntLiteral(_) => true,
            Expression::StaticMemberExpression(m) => self.is_plain_read(&m.object),
            Expression::ComputedMemberExpression(m) => {
                self.is_plain_read(&m.object) && self.is_plain_read(&m.expression)
            }
            Expression::ChainExpression(c) => match &c.expression {
                ChainElement::StaticMemberExpression(m) => self.is_plain_read(&m.object),
                ChainElement::ComputedMemberExpression(m) => {
                    self.is_plain_read(&m.object) && self.is_plain_read(&m.expression)
                }
                _ => false,
            },
            Expression::TemplateLiteral(t) => {
                t.expressions.iter().all(|e| self.is_plain_read(e))
            }
            Expression::UnaryExpression(u) => {
                u.operator != UnaryOperator::Delete && self.is_plain_read(&u.argument)
            }
            Expression::BinaryExpression(b) => {
                self.is_plain_read(&b.left) && self.is_plain_read(&b.right)
            }
            Expression::LogicalExpression(l) => {
                self.is_plain_read(&l.left) && self.is_plain_read(&l.right)
            }
            Expression::ConditionalExpression(c) => {
                self.is_plain_read(&c.test)
                    && self.is_plain_read(&c.consequent)
                    && self.is_plain_read(&c.alternate)
            }
            _ => false,
        }
    }

    /// Checks whether `expr` is a direct static property chain off the active `.map()` row item
    /// (e.g. `item.text` or `item.user.name`), returning the property chain `["text"]` for `_$field`!
    pub fn extract_row_field_chain(&self, expr: &Expression<'_>) -> Option<Vec<String>> {
        let row = self.row?;
        let mut chain = Vec::new();
        let mut cur = unwrap_parens(expr);
        loop {
            match cur {
                Expression::StaticMemberExpression(m) => {
                    chain.push(m.property.name.as_str().to_string());
                    cur = unwrap_parens(&m.object);
                }
                Expression::Identifier(id) => {
                    if self.symbol_of(id) == Some(row.item_symbol) && !chain.is_empty() {
                        chain.reverse();
                        return Some(chain);
                    }
                    return None;
                }
                _ => return None,
            }
        }
    }

    /// Checks whether `expr` is a direct single-level `props.<key>` read (or destructured prop ident)
    /// eligible for `_$place(props, "<key>")` when placed directly as a JSX child!
    pub fn extract_placed_prop(&self, expr: &Expression<'_>) -> Option<(String, String)> {
        let inner = unwrap_parens(expr);
        match inner {
            Expression::StaticMemberExpression(m) => {
                if let Expression::Identifier(obj_id) = unwrap_parens(&m.object) {
                    if self.is_props_ident(obj_id) {
                        return Some((
                            obj_id.name.as_str().to_string(),
                            m.property.name.as_str().to_string(),
                        ));
                    }
                }
                None
            }
            Expression::Identifier(id) => {
                let sid = self.symbol_of(id)?;
                self.analysis.destructured_prop_bindings.get(&sid).cloned()
            }
            _ => None,
        }
    }
}

pub fn unwrap_parens<'a>(mut expr: &'a Expression<'a>) -> &'a Expression<'a> {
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

/// Checks if an expression yields JSX (directly or in ternary/logical arms) for slot props (`_$slots`).
pub fn expr_yields_jsx(expr: &Expression<'_>) -> bool {
    match unwrap_parens(expr) {
        Expression::JSXElement(_) | Expression::JSXFragment(_) => true,
        Expression::ConditionalExpression(c) => {
            expr_yields_jsx(&c.consequent) || expr_yields_jsx(&c.alternate)
        }
        Expression::LogicalExpression(l) => expr_yields_jsx(&l.right),
        _ => false,
    }
}

/// Checks if a binary comparison `a === b` / `a !== b` inside a keyed `.map()` row matches
/// `auto-selector`: one side is `src()` (unmodified outer signal/imported identifier) and the
/// other side is a pure row key expression reading the row param with no calls.
pub fn match_auto_selector<'a>(
    bin: &'a BinaryExpression<'a>,
    rcx: &ReactCtx<'_>,
) -> Option<(bool, &'a IdentifierReference<'a>, &'a Expression<'a>)> {
    let negated = match bin.operator {
        BinaryOperator::StrictEquality => false,
        BinaryOperator::StrictInequality => true,
        _ => return None,
    };
    let row = rcx.row?;
    if let Some(src_id) = as_outer_signal_call(&bin.left, rcx, row) {
        if is_pure_row_key_expr(&bin.right, rcx, row) {
            return Some((negated, src_id, &bin.right));
        }
    }
    if let Some(src_id) = as_outer_signal_call(&bin.right, rcx, row) {
        if is_pure_row_key_expr(&bin.left, rcx, row) {
            return Some((negated, src_id, &bin.left));
        }
    }
    None
}

fn as_outer_signal_call<'a>(
    expr: &'a Expression<'a>,
    rcx: &ReactCtx<'_>,
    row: &RowContext,
) -> Option<&'a IdentifierReference<'a>> {
    let Expression::CallExpression(call) = unwrap_parens(expr) else {
        return None;
    };
    if !call.arguments.is_empty() {
        return None;
    }
    let Expression::Identifier(id) = unwrap_parens(&call.callee) else {
        return None;
    };
    let sid = rcx.symbol_of(id)?;
    if sid == row.item_symbol || row.index_symbol == Some(sid) {
        return None;
    }
    if rcx.scoping.symbol_is_mutated(sid) {
        return None;
    }
    if rcx.analysis.signal_symbols.contains(&sid) || rcx.analysis.imported_symbols.contains(&sid) {
        Some(id)
    } else {
        None
    }
}

fn is_pure_row_key_expr(expr: &Expression<'_>, rcx: &ReactCtx<'_>, row: &RowContext) -> bool {
    let mut reads_row = false;
    let ok = check_row_key_inner(expr, rcx, row, &mut reads_row);
    ok && reads_row
}

fn check_row_key_inner(
    expr: &Expression<'_>,
    rcx: &ReactCtx<'_>,
    row: &RowContext,
    reads_row: &mut bool,
) -> bool {
    match unwrap_parens(expr) {
        Expression::Identifier(id) => {
            if let Some(sid) = rcx.symbol_of(id) {
                if sid == row.item_symbol || row.index_symbol == Some(sid) {
                    *reads_row = true;
                }
            }
            true
        }
        Expression::StaticMemberExpression(m) => {
            check_row_key_inner(&m.object, rcx, row, reads_row)
        }
        Expression::ComputedMemberExpression(m) => {
            check_row_key_inner(&m.object, rcx, row, reads_row)
                && check_row_key_inner(&m.expression, rcx, row, reads_row)
        }
        Expression::StringLiteral(_)
        | Expression::NumericLiteral(_)
        | Expression::BooleanLiteral(_)
        | Expression::NullLiteral(_)
        | Expression::BigIntLiteral(_) => true,
        Expression::TemplateLiteral(t) => t
            .expressions
            .iter()
            .all(|e| check_row_key_inner(e, rcx, row, reads_row)),
        Expression::UnaryExpression(u) => {
            u.operator != UnaryOperator::Delete
                && check_row_key_inner(&u.argument, rcx, row, reads_row)
        }
        Expression::BinaryExpression(b) => {
            matches!(
                b.operator,
                BinaryOperator::Addition
                    | BinaryOperator::Subtraction
                    | BinaryOperator::Multiplication
                    | BinaryOperator::Division
                    | BinaryOperator::Remainder
                    | BinaryOperator::Exponential
            ) && check_row_key_inner(&b.left, rcx, row, reads_row)
                && check_row_key_inner(&b.right, rcx, row, reads_row)
        }
        _ => false,
    }
}
