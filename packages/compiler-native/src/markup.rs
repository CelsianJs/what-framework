//! Shared JSX markup utilities: tag/attribute classification, text normalization,
//! static HTML template formatting, and child slot layout matching `babel/dom.js` & `babel/markup.js`.

use oxc_ast::ast::*;

use crate::tables::*;

pub fn jsx_element_name_str(name: &JSXElementName<'_>) -> Option<String> {
    match name {
        JSXElementName::Identifier(id) => Some(id.name.as_str().to_string()),
        JSXElementName::IdentifierReference(id) => Some(id.name.as_str().to_string()),
        JSXElementName::ThisExpression(_) => Some("this".to_string()),
        JSXElementName::MemberExpression(me) => Some(jsx_member_expr_str(me)),
        JSXElementName::NamespacedName(_) => None,
    }
}

fn jsx_member_expr_str(me: &JSXMemberExpression<'_>) -> String {
    let obj = match &me.object {
        JSXMemberExpressionObject::IdentifierReference(id) => id.name.as_str().to_string(),
        JSXMemberExpressionObject::ThisExpression(_) => "this".to_string(),
        JSXMemberExpressionObject::MemberExpression(inner) => jsx_member_expr_str(inner),
    };
    format!("{obj}.{}", me.property.name.as_str())
}

pub fn is_component_element(el: &JSXElement<'_>) -> bool {
    match &el.opening_element.name {
        JSXElementName::Identifier(id) => {
            let s = id.name.as_str();
            s.chars().next().is_some_and(|c| c.is_ascii_uppercase()) || s.contains('.')
        }
        JSXElementName::IdentifierReference(_)
        | JSXElementName::MemberExpression(_)
        | JSXElementName::ThisExpression(_) => true,
        JSXElementName::NamespacedName(_) => false,
    }
}

pub fn attr_raw_name(name: &JSXAttributeName<'_>) -> String {
    match name {
        JSXAttributeName::Identifier(id) => id.name.as_str().to_string(),
        JSXAttributeName::NamespacedName(ns) => {
            format!("{}:{}", ns.namespace.name.as_str(), ns.name.name.as_str())
        }
    }
}

pub fn is_event_attr_name(name: &str) -> bool {
    name.len() > 2 && name.as_bytes()[0..2].eq_ignore_ascii_case(b"on")
}

pub fn writer_name(raw_name: &str) -> String {
    if is_event_attr_name(raw_name) && !raw_name.contains('|') {
        raw_name.to_ascii_lowercase()
    } else {
        attribute_name(raw_name).to_string()
    }
}

pub fn static_string_attr_value(el: &JSXElement<'_>, target: &str) -> Option<String> {
    let mut found = None;
    for item in &el.opening_element.attributes {
        if let JSXAttributeItem::Attribute(a) = item {
            let name = attr_raw_name(&a.name);
            if name.eq_ignore_ascii_case(target) {
                match &a.value {
                    Some(JSXAttributeValue::StringLiteral(s)) => {
                        found = s.value.as_str().and_then(decode_jsx_entities);
                    }
                    Some(JSXAttributeValue::ExpressionContainer(ec)) => {
                        if let JSXExpression::StringLiteral(s) = &ec.expression {
                            found = s.value.as_str().map(str::to_string);
                        } else {
                            found = None;
                        }
                    }
                    _ => found = None,
                }
            }
        }
    }
    found
}

/// Exact port of `markup.js:isFieldProp`: `value`/`defaultValue`/`checked`/`defaultChecked` on
/// `input`/`textarea`/`select`, EXCEPT `value`/`defaultValue` on `<input>` with a static
/// attribute-value `type` (`checkbox`, `radio`, `hidden`, `submit`, `reset`, `button`, `image`).
pub fn is_field_prop(tag: &str, attr_name: &str, el: &JSXElement<'_>) -> bool {
    if !is_field_tag(tag) || !is_field_prop_name(attr_name) {
        return false;
    }
    if tag == "input" && matches!(attr_name, "value" | "defaultValue") {
        if let Some(ty) = static_string_attr_value(el, "type") {
            if is_attribute_value_type(&ty) {
                return false;
            }
        }
    }
    true
}

/// Exact port of JSX text whitespace normalization (`babel/markup.js:normalizeJsxText`).
pub fn normalize_jsx_text(raw: &str) -> Option<String> {
    if !raw.contains('\n') && !raw.contains('\r') {
        return decode_jsx_entities(raw);
    }
    let normalized_newlines = raw.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized_newlines.split('\n').collect();
    let last_idx = lines.len().saturating_sub(1);
    let mut cleaned: Vec<&str> = Vec::with_capacity(lines.len());
    for (i, line) in lines.iter().enumerate() {
        let mut s = *line;
        if i != 0 {
            s = s.trim_start_matches([' ', '\t']);
        }
        if i != last_idx {
            s = s.trim_end_matches([' ', '\t']);
        }
        if !s.is_empty() {
            cleaned.push(s);
        }
    }
    if cleaned.is_empty() {
        return Some(String::new());
    }
    decode_jsx_entities(&cleaned.join(" "))
}

pub fn can_omit_attr_quotes(val: &str) -> bool {
    !val.is_empty()
        && !val.bytes().any(|b| {
            b.is_ascii_whitespace() || matches!(b, b'"' | b'\'' | b'=' | b'<' | b'>' | b'`' | b'&')
        })
}

/// Formats a static HTML attribute for DOM `_$template(...)`, returning `(fragment, ended_with_quote)`.
pub fn format_static_attr_dom(
    attr_name: &str,
    value: Option<&str>,
    prev_was_quoted: bool,
) -> (String, bool) {
    let sep = if prev_was_quoted { "" } else { " " };
    match value {
        None => {
            if is_enumerated_attr(attr_name) {
                (format!("{sep}{attr_name}=true"), false)
            } else {
                (format!("{sep}{attr_name}"), false)
            }
        }
        Some(v) => {
            if can_omit_attr_quotes(v) {
                (format!("{sep}{attr_name}={v}"), false)
            } else {
                let escaped = escape_html(v);
                (format!("{sep}{attr_name}=\"{escaped}\""), true)
            }
        }
    }
}

/// Strips trailing closing tags from a DOM template string: `html.replace(/(?:<\/[a-zA-Z][\w:.-]*>)+$/, '')`.
pub fn strip_trailing_closing_tags(mut html: &str) -> &str {
    loop {
        if !html.ends_with('>') {
            break;
        }
        let Some(open) = html.rfind("</") else { break; };
        let tag = &html[open + 2..html.len() - 1];
        let mut chars = tag.chars();
        let valid = chars.next().is_some_and(|c| c.is_ascii_alphabetic())
            && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ':' | '.' | '-'));
        if valid {
            html = &html[..open];
        } else {
            break;
        }
    }
    html
}

/// Returns whether a JSXElement has a `key` attribute whose value is live (non-static / outside a list row).
/// For our layout classifier, an intrinsic element with a `key` prop outside a list row is dynamic.
pub fn element_has_key_attr<'a>(el: &'a JSXElement<'a>) -> Option<&'a JSXAttribute<'a>> {
    for item in &el.opening_element.attributes {
        if let JSXAttributeItem::Attribute(a) = item {
            if attr_raw_name(&a.name) == "key" {
                return Some(a);
            }
        }
    }
    None
}

#[derive(Debug, Clone, Copy)]
pub enum DynamicChild<'a> {
    Expr(&'a Expression<'a>),
    Component(&'a JSXElement<'a>),
    KeyedIntrinsic(&'a JSXElement<'a>),
}

#[derive(Debug, Clone)]
pub enum LayoutSlotKind<'a> {
    Text(String),
    Element(&'a JSXElement<'a>),
    Dynamic(DynamicChild<'a>),
    /// Packed text-only dynamic array (`textOnly = 2` mode in `dom.js:103-108`)
    TextOnlyPacked(Vec<TextOnlyPiece<'a>>),
}

#[derive(Debug, Clone)]
pub enum TextOnlyPiece<'a> {
    Text(String),
    Expr(&'a Expression<'a>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChildMarker {
    /// Only child of its parent (`marker = undefined`, hydratable flag = 3).
    OnlyChild,
    /// Last of >=2 children (`marker = null`, hydratable flag = 2).
    Append,
    /// Insert before the existing static DOM child at `dom_index` (hydratable flag = 0).
    BeforeNode(usize),
    /// Insert before a `<!>` comment placeholder at `dom_index` (hydratable flag = 1).
    Placeholder(usize),
}

#[derive(Debug, Clone)]
pub struct LayoutSlot<'a> {
    pub kind: LayoutSlotKind<'a>,
    /// Index in the parent's static template DOM `childNodes` (for `Element`, `Text`, and `Placeholder` dynamic slots).
    pub dom_index: Option<usize>,
    pub marker: Option<ChildMarker>,
}

/// Exact port of `babel/dom.js:76-144` (`layoutChildren`).
pub fn layout_children<'a>(
    children: &'a [JSXChild<'a>],
    text_only: bool,
    row_key_el_span: Option<u32>,
) -> Result<Vec<LayoutSlot<'a>>, &'static str> {
    let mut flat: Vec<LayoutSlotKind<'a>> = Vec::new();
    flatten_children(children, row_key_el_span, &mut flat)?;

    // Merge adjacent text slots
    let mut merged: Vec<LayoutSlotKind<'a>> = Vec::with_capacity(flat.len());
    for item in flat {
        match item {
            LayoutSlotKind::Text(t) => {
                if t.is_empty() {
                    continue;
                }
                if let Some(LayoutSlotKind::Text(prev)) = merged.last_mut() {
                    prev.push_str(&t);
                } else {
                    merged.push(LayoutSlotKind::Text(t));
                }
            }
            other => merged.push(other),
        }
    }

    if merged.is_empty() {
        return Ok(Vec::new());
    }

    // Check if text_only mode needs packing: if any dynamic slot would need a `<!>` placeholder
    if text_only {
        let first_dyn = merged
            .iter()
            .position(|s| matches!(s, LayoutSlotKind::Dynamic(_)));
        if let Some(idx) = first_dyn {
            let needs_pack = merged.len() > 1
                && merged[idx..].iter().enumerate().any(|(rel, s)| {
                    if !matches!(s, LayoutSlotKind::Dynamic(_)) {
                        return false;
                    }
                    let abs = idx + rel;
                    abs + 1 < merged.len()
                });
            if needs_pack {
                let mut pieces = Vec::new();
                for slot in merged.drain(idx..) {
                    match slot {
                        LayoutSlotKind::Text(t) => pieces.push(TextOnlyPiece::Text(t)),
                        LayoutSlotKind::Dynamic(DynamicChild::Expr(e)) => {
                            pieces.push(TextOnlyPiece::Expr(e))
                        }
                        _ => return Err("text_only_non_text_child"),
                    }
                }
                merged.push(LayoutSlotKind::TextOnlyPacked(pieces));
            }
        }
    }

    let n = merged.len();
    let mut out: Vec<LayoutSlot<'a>> = Vec::with_capacity(n);
    let mut dom_index: usize = 0;

    // First pass: assign dom_index and placeholder flags
    let mut slot_dom_indices: Vec<Option<usize>> = vec![None; n];
    let mut slot_placeholders: Vec<bool> = vec![false; n];
    let mut after_text = false;

    for i in 0..n {
        match &merged[i] {
            LayoutSlotKind::Text(_) => {
                slot_dom_indices[i] = Some(dom_index);
                dom_index += 1;
                after_text = true;
            }
            LayoutSlotKind::Element(_) => {
                slot_dom_indices[i] = Some(dom_index);
                dom_index += 1;
                after_text = false;
            }
            LayoutSlotKind::Dynamic(_) | LayoutSlotKind::TextOnlyPacked(_) => {
                if n == 1 || i + 1 == n {
                    // OnlyChild or Append: no DOM placeholder needed
                } else {
                    let next_can_be_marker = match &merged[i + 1] {
                        LayoutSlotKind::Element(_) => true,
                        LayoutSlotKind::Text(_) => !after_text,
                        _ => false,
                    };
                    if !next_can_be_marker {
                        slot_placeholders[i] = true;
                        slot_dom_indices[i] = Some(dom_index);
                        dom_index += 1;
                        after_text = false;
                    }
                }
            }
        }
    }

    // Second pass: compute final ChildMarker for each dynamic slot
    for (i, kind) in merged.into_iter().enumerate() {
        let marker = match &kind {
            LayoutSlotKind::Dynamic(_) | LayoutSlotKind::TextOnlyPacked(_) => {
                if n == 1 {
                    Some(ChildMarker::OnlyChild)
                } else if i + 1 == n {
                    Some(ChildMarker::Append)
                } else if slot_placeholders[i] {
                    Some(ChildMarker::Placeholder(slot_dom_indices[i].unwrap()))
                } else {
                    Some(ChildMarker::BeforeNode(slot_dom_indices[i + 1].unwrap()))
                }
            }
            _ => None,
        };
        out.push(LayoutSlot {
            kind,
            dom_index: slot_dom_indices[i],
            marker,
        });
    }

    Ok(out)
}

fn flatten_children<'a>(
    children: &'a [JSXChild<'a>],
    row_key_el_span: Option<u32>,
    out: &mut Vec<LayoutSlotKind<'a>>,
) -> Result<(), &'static str> {
    for ch in children {
        match ch {
            JSXChild::Text(t) => {
                let norm = normalize_jsx_text(t.value.as_str()).ok_or("unknown_jsx_entity")?;
                if !norm.is_empty() {
                    out.push(LayoutSlotKind::Text(norm));
                }
            }
            JSXChild::Fragment(f) => {
                flatten_children(&f.children, row_key_el_span, out)?;
            }
            JSXChild::Element(el) => {
                if is_component_element(el) {
                    out.push(LayoutSlotKind::Dynamic(DynamicChild::Component(el)));
                } else if element_has_key_attr(el).is_some()
                    && row_key_el_span != Some(el.span.start)
                {
                    // Intrinsic element with key outside direct row root -> keyed dynamic child
                    out.push(LayoutSlotKind::Dynamic(DynamicChild::KeyedIntrinsic(el)));
                } else {
                    out.push(LayoutSlotKind::Element(el));
                }
            }
            JSXChild::ExpressionContainer(ec) => match &ec.expression {
                JSXExpression::EmptyExpression(_) => {}
                _ => {
                    if let Some(expr) = ec.expression.as_expression() {
                        out.push(LayoutSlotKind::Dynamic(DynamicChild::Expr(expr)));
                    }
                }
            },
            JSXChild::Spread(_) => return Err("jsx_spread_child"),
        }
    }
    Ok(())
}
