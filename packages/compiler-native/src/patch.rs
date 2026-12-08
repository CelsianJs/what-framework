//! Byte-range source patching, JS string literal quoting, and fast VLQ V3 source maps.

use oxc_ast::ast::*;
use oxc_span::{GetSpan, Span};

#[derive(Debug, Clone)]
pub struct Patch {
    pub start: u32,
    pub end: u32,
    pub text: String,
    /// Order tie-breaker for zero-length insertions at the same offset.
    pub order: u32,
}

#[derive(Debug, Default)]
pub struct PatchSet {
    patches: Vec<Patch>,
    next_order: u32,
}

impl PatchSet {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn replace(&mut self, start: u32, end: u32, text: String) {
        let order = self.next_order;
        self.next_order += 1;
        self.patches.push(Patch {
            start,
            end,
            text,
            order,
        });
    }

    pub fn insert(&mut self, pos: u32, text: String) {
        self.replace(pos, pos, text);
    }

    pub fn apply(mut self, source: &str, base_offset: u32) -> String {
        if self.patches.is_empty() {
            return source.to_string();
        }
        self.patches
            .sort_by_key(|p| (p.start, p.end, p.order));
        let mut out = String::with_capacity(source.len() + 256);
        let mut cursor = base_offset as usize;
        let end_limit = base_offset as usize + source.len();
        for p in &self.patches {
            let s = p.start as usize;
            let e = p.end as usize;
            if s < cursor || e > end_limit || s > e {
                // Overlapping patch; skip defensively (should never happen for valid AST ranges).
                continue;
            }
            if s > cursor {
                out.push_str(&source[cursor - base_offset as usize..s - base_offset as usize]);
            }
            out.push_str(&p.text);
            cursor = e;
        }
        if cursor < end_limit {
            out.push_str(&source[cursor - base_offset as usize..]);
        }
        out
    }

    pub fn apply_with_sourcemap(
        mut self,
        source: &str,
        filename: &str,
        generate_map: bool,
    ) -> (String, Option<String>) {
        if !generate_map {
            return (self.apply(source, 0), None);
        }
        self.patches
            .sort_by_key(|p| (p.start, p.end, p.order));

        // Precompute line start byte offsets of original source for O(log N) lookup.
        let mut line_starts: Vec<usize> = vec![0];
        for (i, b) in source.bytes().enumerate() {
            if b == b'\n' {
                line_starts.push(i + 1);
            }
        }
        let orig_pos = |byte_off: usize| -> (u32, u32) {
            let line = match line_starts.binary_search(&byte_off) {
                Ok(idx) => idx,
                Err(idx) => idx.saturating_sub(1),
            };
            let line_start = line_starts[line];
            let col = source[line_start..byte_off].encode_utf16().count() as u32;
            (line as u32, col)
        };

        let mut out = String::with_capacity(source.len() + 512);
        let mut mappings = String::with_capacity(source.len() / 2);
        let mut gen_col: i64 = 0;
        let mut prev_gen_col: i64 = 0;
        let mut prev_orig_line: i64 = 0;
        let mut prev_orig_col: i64 = 0;
        let mut line_has_seg = false;

        let push_seg = |mappings: &mut String,
                        line_has_seg: &mut bool,
                        gcol: i64,
                        prev_gcol: &mut i64,
                        oline: i64,
                        prev_oline: &mut i64,
                        ocol: i64,
                        prev_ocol: &mut i64| {
            if *line_has_seg {
                mappings.push(',');
            }
            *line_has_seg = true;
            vlq_encode(mappings, gcol - *prev_gcol);
            *prev_gcol = gcol;
            vlq_encode(mappings, 0); // source index 0
            vlq_encode(mappings, oline - *prev_oline);
            *prev_oline = oline;
            vlq_encode(mappings, ocol - *prev_ocol);
            *prev_ocol = ocol;
        };

        let mut emit_chunk = |chunk: &str, orig_start: usize, map_lines: bool| {
            let (mut ol, mut oc) = orig_pos(orig_start);
            let mut is_first_line = true;
            for line in chunk.split('\n') {
                if !is_first_line {
                    out.push('\n');
                    mappings.push(';');
                    gen_col = 0;
                    prev_gen_col = 0;
                    line_has_seg = false;
                    if map_lines {
                        ol += 1;
                        oc = 0;
                    }
                }
                is_first_line = false;
                if !line.is_empty() {
                    push_seg(
                        &mut mappings,
                        &mut line_has_seg,
                        gen_col,
                        &mut prev_gen_col,
                        ol as i64,
                        &mut prev_orig_line,
                        oc as i64,
                        &mut prev_orig_col,
                    );
                    out.push_str(line);
                    gen_col += line.encode_utf16().count() as i64;
                }
            }
        };

        let mut cursor = 0usize;
        for p in &self.patches {
            let s = p.start as usize;
            let e = p.end as usize;
            if s < cursor || e > source.len() || s > e {
                continue;
            }
            if s > cursor {
                emit_chunk(&source[cursor..s], cursor, true);
            }
            if !p.text.is_empty() {
                emit_chunk(&p.text, s.min(source.len()), false);
            }
            cursor = e;
        }
        if cursor < source.len() {
            emit_chunk(&source[cursor..], cursor, true);
        }

        let base_name = std::path::Path::new(filename)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(filename);
        let map_json = format!(
            "{{\"version\":3,\"sources\":[{}],\"names\":[],\"mappings\":{},\"sourcesContent\":[{}]}}",
            js_string_literal(base_name),
            js_string_literal(&mappings),
            js_string_literal(source)
        );
        (out, Some(map_json))
    }
}

const VLQ_CHARS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn vlq_encode(out: &mut String, value: i64) {
    let mut v = if value < 0 {
        ((-value) << 1) + 1
    } else {
        value << 1
    };
    loop {
        let mut digit = (v & 31) as usize;
        v >>= 5;
        if v > 0 {
            digit |= 32;
        }
        out.push(VLQ_CHARS[digit] as char);
        if v == 0 {
            break;
        }
    }
}

pub fn js_string_literal(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000C}' => out.push_str("\\f"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub fn is_valid_js_ident(s: &str) -> bool {
    let mut chars = s.chars();
    let Some(first) = chars.next() else { return false; };
    if !(first.is_ascii_alphabetic() || first == '_' || first == '$') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

pub fn js_prop_key(name: &str) -> String {
    if is_valid_js_ident(name) {
        name.to_string()
    } else {
        js_string_literal(name)
    }
}

/// Checks whether a Program contains any TypeScript-only constructs we don't strip via simple spans
/// (e.g. `enum`, `namespace`, parameter properties, `import =`), returning `Err(reason)` to bail out,
/// or `Ok(spans_to_erase)` for clean type-only syntax (annotations, `type`/`interface`, `import type`,
/// `as`, `satisfies`, `!`, generic type params/args).
pub fn collect_ts_strip_spans<'a>(
    program: &'a Program<'a>,
    source: &str,
) -> Result<Vec<(u32, u32)>, &'static str> {
    let mut erasures: Vec<(u32, u32)> = Vec::new();
    for stmt in &program.body {
        collect_stmt_ts(stmt, source, &mut erasures)?;
    }
    Ok(erasures)
}

fn collect_stmt_ts<'a>(
    stmt: &'a Statement<'a>,
    source: &str,
    out: &mut Vec<(u32, u32)>,
) -> Result<(), &'static str> {
    match stmt {
        Statement::TSTypeAliasDeclaration(d) => out.push((d.span.start, d.span.end)),
        Statement::TSInterfaceDeclaration(d) => out.push((d.span.start, d.span.end)),
        Statement::TSEnumDeclaration(_)
        | Statement::TSExternalModuleDeclaration(_)
        | Statement::TSNamespaceDeclaration(_)
        | Statement::TSImportEqualsDeclaration(_)
        | Statement::TSExportAssignment(_)
        | Statement::TSNamespaceExportDeclaration(_)
        | Statement::TSGlobalDeclaration(_) => return Err("ts_runtime_syntax"),
        Statement::ImportDeclaration(d) => {
            if d.import_kind.is_type() {
                out.push((d.span.start, d.span.end));
            } else if let Some(specs) = &d.specifiers {
                for spec in specs {
                    if let ImportDeclarationSpecifier::ImportSpecifier(is) = spec {
                        if is.import_kind.is_type() {
                            return Err("ts_inline_type_import");
                        }
                    }
                }
            }
        }
        Statement::ExportDeclaration(d) => {
            if matches!(
                d.declaration,
                Declaration::TSTypeAliasDeclaration(_)
                    | Declaration::TSInterfaceDeclaration(_)
            ) {
                out.push((d.span.start, d.span.end));
            } else {
                collect_decl_ts(&d.declaration, source, out)?;
            }
        }
        Statement::ExportNamedDeclaration(d) => {
            if d.export_kind.is_type() {
                out.push((d.span.start, d.span.end));
            }
        }
        Statement::ExportFromDeclaration(d) => {
            if d.export_kind.is_type() {
                out.push((d.span.start, d.span.end));
            }
        }
        Statement::ExportDefaultDeclaration(d) => match &d.declaration {
            ExportDefaultDeclarationKind::FunctionDeclaration(f) => collect_fn_ts(f, source, out)?,
            ExportDefaultDeclarationKind::ClassDeclaration(_) => return Err("ts_class"),
            ExportDefaultDeclarationKind::TSInterfaceDeclaration(_) => {
                out.push((d.span.start, d.span.end));
            }
            expr => {
                if let Some(e) = expr.as_expression() {
                    collect_expr_ts(e, source, out)?;
                }
            }
        },
        Statement::VariableDeclaration(v) => {
            if v.declare {
                out.push((v.span.start, v.span.end));
                return Ok(());
            }
            for d in &v.declarations {
                if let Some(ta) = &d.type_annotation {
                    out.push((ta.span.start, ta.span.end));
                }
                collect_binding_pattern_ts(&d.id, source, out)?;
                if let Some(init) = &d.init {
                    collect_expr_ts(init, source, out)?;
                }
            }
        }
        Statement::FunctionDeclaration(f) => collect_fn_ts(f, source, out)?,
        Statement::ClassDeclaration(_) => {}
        Statement::BlockStatement(b) => {
            for s in &b.body {
                collect_stmt_ts(s, source, out)?;
            }
        }
        Statement::ExpressionStatement(e) => collect_expr_ts(&e.expression, source, out)?,
        Statement::ReturnStatement(r) => {
            if let Some(arg) = &r.argument {
                collect_expr_ts(arg, source, out)?;
            }
        }
        Statement::IfStatement(i) => {
            collect_expr_ts(&i.test, source, out)?;
            collect_stmt_ts(&i.consequent, source, out)?;
            if let Some(alt) = &i.alternate {
                collect_stmt_ts(alt, source, out)?;
            }
        }
        Statement::ForStatement(f) => {
            if let Some(init) = &f.init {
                match init {
                    ForStatementInit::VariableDeclaration(v) => {
                        for d in &v.declarations {
                            collect_binding_pattern_ts(&d.id, source, out)?;
                            if let Some(i) = &d.init {
                                collect_expr_ts(i, source, out)?;
                            }
                        }
                    }
                    _ => {
                        if let Some(e) = init.as_expression() {
                            collect_expr_ts(e, source, out)?;
                        }
                    }
                }
            }
            if let Some(t) = &f.test {
                collect_expr_ts(t, source, out)?;
            }
            if let Some(u) = &f.update {
                collect_expr_ts(u, source, out)?;
            }
            collect_stmt_ts(&f.body, source, out)?;
        }
        Statement::ForOfStatement(f) => {
            collect_expr_ts(&f.right, source, out)?;
            collect_stmt_ts(&f.body, source, out)?;
        }
        Statement::ForInStatement(f) => {
            collect_expr_ts(&f.right, source, out)?;
            collect_stmt_ts(&f.body, source, out)?;
        }
        Statement::WhileStatement(w) => {
            collect_expr_ts(&w.test, source, out)?;
            collect_stmt_ts(&w.body, source, out)?;
        }
        Statement::SwitchStatement(sw) => {
            collect_expr_ts(&sw.discriminant, source, out)?;
            for c in &sw.cases {
                if let Some(t) = &c.test {
                    collect_expr_ts(t, source, out)?;
                }
                for s in &c.consequent {
                    collect_stmt_ts(s, source, out)?;
                }
            }
        }
        Statement::TryStatement(tr) => {
            for s in &tr.block.body {
                collect_stmt_ts(s, source, out)?;
            }
            if let Some(h) = &tr.handler {
                if let Some(p) = &h.param {
                    collect_binding_pattern_ts(&p.pattern, source, out)?;
                }
                for s in &h.body.body {
                    collect_stmt_ts(s, source, out)?;
                }
            }
            if let Some(fin) = &tr.finalizer {
                for s in &fin.body {
                    collect_stmt_ts(s, source, out)?;
                }
            }
        }
        Statement::ThrowStatement(t) => collect_expr_ts(&t.argument, source, out)?,
        _ => {}
    }
    Ok(())
}

fn collect_decl_ts<'a>(
    decl: &'a Declaration<'a>,
    source: &str,
    out: &mut Vec<(u32, u32)>,
) -> Result<(), &'static str> {
    match decl {
        Declaration::VariableDeclaration(v) => {
            if v.declare {
                out.push((v.span.start, v.span.end));
                return Ok(());
            }
            for d in &v.declarations {
                if let Some(ta) = &d.type_annotation {
                    out.push((ta.span.start, ta.span.end));
                }
                collect_binding_pattern_ts(&d.id, source, out)?;
                if let Some(init) = &d.init {
                    collect_expr_ts(init, source, out)?;
                }
            }
        }
        Declaration::FunctionDeclaration(f) => collect_fn_ts(f, source, out)?,
        Declaration::TSTypeAliasDeclaration(d) => out.push((d.span.start, d.span.end)),
        Declaration::TSInterfaceDeclaration(d) => out.push((d.span.start, d.span.end)),
        Declaration::TSEnumDeclaration(_)
        | Declaration::TSExternalModuleDeclaration(_)
        | Declaration::TSNamespaceDeclaration(_)
        | Declaration::TSImportEqualsDeclaration(_)
        | Declaration::TSGlobalDeclaration(_) => return Err("ts_runtime_syntax"),
        Declaration::ClassDeclaration(_) => {}
    }
    Ok(())
}

fn collect_fn_ts<'a>(
    f: &'a Function<'a>,
    source: &str,
    out: &mut Vec<(u32, u32)>,
) -> Result<(), &'static str> {
    if f.declare || f.body.is_none() {
        out.push((f.span.start, f.span.end));
        return Ok(());
    }
    if let Some(tp) = &f.type_parameters {
        out.push((tp.span.start, tp.span.end));
    }
    if f.this_param.is_some() {
        return Err("ts_this_param");
    }
    for p in &f.params.items {
        if p.optional {
            return Err("ts_optional_param");
        }
        if let Some(ta) = &p.type_annotation {
            out.push((ta.span.start, ta.span.end));
        }
        collect_binding_pattern_ts(&p.pattern, source, out)?;
    }
    if let Some(rest) = &f.params.rest {
        collect_binding_pattern_ts(&rest.rest.argument, source, out)?;
        if let Some(ta) = &rest.type_annotation {
            out.push((ta.span.start, ta.span.end));
        }
    }
    if let Some(rt) = &f.return_type {
        out.push((rt.span.start, rt.span.end));
    }
    if let Some(body) = &f.body {
        for s in &body.statements {
            collect_stmt_ts(s, source, out)?;
        }
    }
    Ok(())
}

fn collect_binding_pattern_ts<'a>(
    pat: &'a BindingPattern<'a>,
    source: &str,
    out: &mut Vec<(u32, u32)>,
) -> Result<(), &'static str> {
    match pat {
        BindingPattern::ObjectPattern(obj) => {
            for prop in &obj.properties {
                collect_binding_pattern_ts(&prop.value, source, out)?;
            }
            if let Some(rest) = &obj.rest {
                collect_binding_pattern_ts(&rest.argument, source, out)?;
            }
        }
        BindingPattern::ArrayPattern(arr) => {
            for elem in &arr.elements {
                if let Some(bp) = elem.as_binding_pattern() {
                    collect_binding_pattern_ts(bp, source, out)?;
                }
            }
            if let Some(rest) = &arr.rest {
                collect_binding_pattern_ts(&rest.argument, source, out)?;
            }
        }
        BindingPattern::AssignmentPattern(ap) => {
            collect_binding_pattern_ts(&ap.left, source, out)?;
            collect_expr_ts(&ap.right, source, out)?;
        }
        BindingPattern::BindingIdentifier(_) => {}
    }
    Ok(())
}

fn collect_expr_ts<'a>(
    expr: &'a Expression<'a>,
    source: &str,
    out: &mut Vec<(u32, u32)>,
) -> Result<(), &'static str> {
    match expr {
        Expression::TSAsExpression(e) => {
            collect_expr_ts(&e.expression, source, out)?;
            out.push((e.expression.span().end, e.span.end));
        }
        Expression::TSSatisfiesExpression(e) => {
            collect_expr_ts(&e.expression, source, out)?;
            out.push((e.expression.span().end, e.span.end));
        }
        Expression::TSNonNullExpression(e) => {
            collect_expr_ts(&e.expression, source, out)?;
            out.push((e.expression.span().end, e.span.end));
        }
        Expression::TSTypeAssertion(_) | Expression::TSInstantiationExpression(_) => {
            return Err("ts_complex_expr");
        }
        Expression::ParenthesizedExpression(p) => collect_expr_ts(&p.expression, source, out)?,
        Expression::ArrowFunctionExpression(a) => {
            if let Some(tp) = &a.type_parameters {
                out.push((tp.span.start, tp.span.end));
            }
            for p in &a.params.items {
                if p.optional {
                    return Err("ts_optional_param");
                }
                if let Some(ta) = &p.type_annotation {
                    out.push((ta.span.start, ta.span.end));
                }
                collect_binding_pattern_ts(&p.pattern, source, out)?;
            }
            if let Some(rest) = &a.params.rest {
                collect_binding_pattern_ts(&rest.rest.argument, source, out)?;
                if let Some(ta) = &rest.type_annotation {
                    out.push((ta.span.start, ta.span.end));
                }
            }
            if let Some(rt) = &a.return_type {
                out.push((rt.span.start, rt.span.end));
            }
            match &a.body {
                ArrowFunctionBody::FunctionBody(fb) => {
                    for s in &fb.statements {
                        collect_stmt_ts(s, source, out)?;
                    }
                }
                other => {
                    if let Some(e) = other.as_expression() {
                        collect_expr_ts(e, source, out)?;
                    }
                }
            }
        }
        Expression::FunctionExpression(f) => collect_fn_ts(f, source, out)?,
        Expression::CallExpression(c) => {
            collect_expr_ts(&c.callee, source, out)?;
            if let Some(ta) = &c.type_arguments {
                out.push((ta.span.start, ta.span.end));
            }
            for arg in &c.arguments {
                if let Some(e) = arg.as_expression() {
                    collect_expr_ts(e, source, out)?;
                } else if let Argument::SpreadElement(s) = arg {
                    collect_expr_ts(&s.argument, source, out)?;
                }
            }
        }
        Expression::NewExpression(n) => {
            collect_expr_ts(&n.callee, source, out)?;
            if let Some(ta) = &n.type_arguments {
                out.push((ta.span.start, ta.span.end));
            }
            for arg in &n.arguments {
                if let Some(e) = arg.as_expression() {
                    collect_expr_ts(e, source, out)?;
                }
            }
        }
        Expression::JSXElement(el) => collect_jsx_el_ts(el, source, out)?,
        Expression::JSXFragment(fr) => {
            for ch in &fr.children {
                collect_jsx_child_ts(ch, source, out)?;
            }
        }
        Expression::ConditionalExpression(c) => {
            collect_expr_ts(&c.test, source, out)?;
            collect_expr_ts(&c.consequent, source, out)?;
            collect_expr_ts(&c.alternate, source, out)?;
        }
        Expression::LogicalExpression(l) => {
            collect_expr_ts(&l.left, source, out)?;
            collect_expr_ts(&l.right, source, out)?;
        }
        Expression::BinaryExpression(b) => {
            collect_expr_ts(&b.left, source, out)?;
            collect_expr_ts(&b.right, source, out)?;
        }
        Expression::UnaryExpression(u) => collect_expr_ts(&u.argument, source, out)?,
        Expression::AssignmentExpression(a) => collect_expr_ts(&a.right, source, out)?,
        Expression::SequenceExpression(s) => {
            for e in &s.expressions {
                collect_expr_ts(e, source, out)?;
            }
        }
        Expression::ArrayExpression(a) => {
            for elem in &a.elements {
                match elem {
                    ArrayExpressionElement::SpreadElement(s) => {
                        collect_expr_ts(&s.argument, source, out)?
                    }
                    _ => {
                        if let Some(e) = elem.as_expression() {
                            collect_expr_ts(e, source, out)?;
                        }
                    }
                }
            }
        }
        Expression::ObjectExpression(o) => {
            for prop in &o.properties {
                match prop {
                    ObjectPropertyKind::ObjectProperty(p) => {
                        collect_expr_ts(&p.value, source, out)?;
                    }
                    ObjectPropertyKind::MethodProperty(m) => {
                        collect_fn_ts(&m.value, source, out)?;
                    }
                    ObjectPropertyKind::SpreadProperty(s) => {
                        collect_expr_ts(&s.argument, source, out)?;
                    }
                }
            }
        }
        Expression::TemplateLiteral(t) => {
            for e in &t.expressions {
                collect_expr_ts(e, source, out)?;
            }
        }
        Expression::ComputedMemberExpression(m) => {
            collect_expr_ts(&m.object, source, out)?;
            collect_expr_ts(&m.expression, source, out)?;
        }
        Expression::StaticMemberExpression(m) => collect_expr_ts(&m.object, source, out)?,
        Expression::ChainExpression(c) => match &c.expression {
            ChainElement::CallExpression(call) => {
                collect_expr_ts(&call.callee, source, out)?;
                if let Some(ta) = &call.type_arguments {
                    out.push((ta.span.start, ta.span.end));
                }
                for a in &call.arguments {
                    if let Some(e) = a.as_expression() {
                        collect_expr_ts(e, source, out)?;
                    }
                }
            }
            ChainElement::ComputedMemberExpression(m) => {
                collect_expr_ts(&m.object, source, out)?;
                collect_expr_ts(&m.expression, source, out)?;
            }
            ChainElement::StaticMemberExpression(m) => collect_expr_ts(&m.object, source, out)?,
            ChainElement::TSNonNullExpression(e) => {
                collect_expr_ts(&e.expression, source, out)?;
                out.push((e.expression.span().end, e.span.end));
            }
            _ => {}
        },
        Expression::AwaitExpression(a) => collect_expr_ts(&a.argument, source, out)?,
        _ => {}
    }
    Ok(())
}

fn collect_jsx_el_ts<'a>(
    el: &'a JSXElement<'a>,
    source: &str,
    out: &mut Vec<(u32, u32)>,
) -> Result<(), &'static str> {
    if let Some(ta) = &el.opening_element.type_arguments {
        out.push((ta.span.start, ta.span.end));
    }
    for attr in &el.opening_element.attributes {
        match attr {
            JSXAttributeItem::Attribute(a) => {
                if let Some(val) = &a.value {
                    match val {
                        JSXAttributeValue::ExpressionContainer(ec) => {
                            if let Some(e) = ec.expression.as_expression() {
                                collect_expr_ts(e, source, out)?;
                            }
                        }
                        JSXAttributeValue::Element(e) => collect_jsx_el_ts(e, source, out)?,
                        JSXAttributeValue::Fragment(f) => {
                            for ch in &f.children {
                                collect_jsx_child_ts(ch, source, out)?;
                            }
                        }
                        JSXAttributeValue::StringLiteral(_) => {}
                    }
                }
            }
            JSXAttributeItem::SpreadAttribute(s) => collect_expr_ts(&s.argument, source, out)?,
        }
    }
    for ch in &el.children {
        collect_jsx_child_ts(ch, source, out)?;
    }
    Ok(())
}

fn collect_jsx_child_ts<'a>(
    ch: &'a JSXChild<'a>,
    source: &str,
    out: &mut Vec<(u32, u32)>,
) -> Result<(), &'static str> {
    match ch {
        JSXChild::Element(e) => collect_jsx_el_ts(e, source, out)?,
        JSXChild::Fragment(f) => {
            for c in &f.children {
                collect_jsx_child_ts(c, source, out)?;
            }
        }
        JSXChild::ExpressionContainer(ec) => {
            if let Some(e) = ec.expression.as_expression() {
                collect_expr_ts(e, source, out)?;
            }
        }
        JSXChild::Spread(s) => collect_expr_ts(&s.expression, source, out)?,
        JSXChild::Text(_) => {}
    }
    Ok(())
}

#[allow(dead_code)]
pub fn span_slice<'a>(source: &'a str, span: Span) -> &'a str {
    &source[span.start as usize..span.end as usize]
}
