//! Exact Rust port of What Framework's shared markup rules, namespace tables,
//! HTML nesting checks, event delegation sets, and reactivity whitelists.

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Namespace {
    Html,
    Svg,
    Math,
    /// MathML text integration point (`<mi>`, `<mo>`, `<mn>`, `<ms>`, `<mtext>`):
    /// HTML for all children except `<mglyph>` and `<malignmark>` which stay MathML.
    MathText,
}

impl Namespace {
    pub fn is_foreign(self) -> bool {
        matches!(self, Namespace::Svg | Namespace::Math)
    }
}

pub fn is_safe_attr_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else { return false; };
    if !(first.is_ascii_alphabetic() || first == '_' || first == ':') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '.' | '_' | '-'))
}

pub fn is_safe_tag_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else { return false; };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'))
}

pub fn is_url_attr(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "href"
            | "src"
            | "action"
            | "formaction"
            | "data"
            | "ping"
            | "xlink:href"
            | "xlinkhref"
            | "values"
            | "to"
            | "from"
            | "by"
    )
}

/// Exact match to `markup-rules.js:isUnsafeUrl`.
pub fn is_unsafe_url(value: &str) -> bool {
    if !value.contains(':') {
        return false;
    }
    let normalized: String = value
        .chars()
        .filter(|c| !c.is_control() && !c.is_whitespace())
        .flat_map(|c| c.to_lowercase())
        .collect();
    for part in normalized.split(';') {
        if part.starts_with("javascript:")
            || part.starts_with("vbscript:")
            || part.starts_with("data:")
        {
            return true;
        }
    }
    false
}

pub fn is_refused_attr(name: &str) -> bool {
    name.eq_ignore_ascii_case("srcdoc") || name.eq_ignore_ascii_case("outerhtml")
}

pub fn is_inner_html_prop(name: &str) -> bool {
    matches!(name, "innerHTML" | "dangerouslySetInnerHTML")
}

pub fn attribute_name(prop: &str) -> &str {
    match prop {
        "className" => "class",
        "htmlFor" => "for",
        "httpEquiv" => "http-equiv",
        "acceptCharset" => "accept-charset",
        _ => prop,
    }
}

pub fn markup_name(prop: &str) -> String {
    match prop {
        "defaultValue" => return "value".to_string(),
        "defaultChecked" => return "checked".to_string(),
        "defaultSelected" => return "selected".to_string(),
        _ => {}
    }
    let mapped = attribute_name(prop);
    if let Some(rest) = mapped.strip_prefix("xlink") {
        if let Some(first) = rest.chars().next() {
            if first.is_ascii_uppercase() {
                return format!("xlink:{}{}", first.to_ascii_lowercase(), &rest[first.len_utf8()..]);
            }
        }
    } else if let Some(rest) = mapped.strip_prefix("xml") {
        if let Some(first) = rest.chars().next() {
            if first.is_ascii_uppercase() {
                return format!("xml:{}{}", first.to_ascii_lowercase(), &rest[first.len_utf8()..]);
            }
        }
    }
    mapped.to_string()
}

pub fn is_field_prop_name(name: &str) -> bool {
    matches!(name, "value" | "defaultValue" | "checked" | "defaultChecked")
}

pub fn is_field_tag(tag: &str) -> bool {
    matches!(tag, "input" | "textarea" | "select")
}

pub fn is_form_control(tag: &str) -> bool {
    matches!(tag, "input" | "select" | "textarea")
}

pub fn is_select_tag(tag: &str) -> bool {
    matches!(tag, "select" | "option")
}

pub fn is_attribute_value_type(ty: &str) -> bool {
    let lower = ty.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "checkbox" | "radio" | "hidden" | "submit" | "reset" | "button" | "image"
    )
}

pub fn is_aria_attr(name: &str) -> bool {
    name == "role" || name.starts_with("aria-")
}

pub fn is_enumerated_attr(name: &str) -> bool {
    name.len() >= 4
        && (is_aria_attr(name)
            || name.starts_with("data-")
            || name.eq_ignore_ascii_case("draggable")
            || name.eq_ignore_ascii_case("spellcheck")
            || name.eq_ignore_ascii_case("contenteditable"))
}

pub fn is_void_element(tag: &str) -> bool {
    matches!(
        tag,
        "area"
            | "base"
            | "br"
            | "col"
            | "embed"
            | "hr"
            | "img"
            | "input"
            | "link"
            | "meta"
            | "param"
            | "source"
            | "track"
            | "wbr"
    )
}

pub fn is_raw_text_element(tag: &str) -> bool {
    matches!(tag, "script" | "style")
}

pub fn is_text_only_element(tag: &str) -> bool {
    matches!(tag, "textarea" | "title")
}

pub fn is_leading_newline_element(tag: &str) -> bool {
    matches!(tag, "pre" | "textarea" | "listing")
}

pub fn is_svg_html_integration_point(tag: &str) -> bool {
    matches!(tag, "foreignObject" | "desc" | "title")
}

pub fn is_mathml_text_integration_point(tag: &str) -> bool {
    matches!(tag, "mi" | "mo" | "mn" | "ms" | "mtext")
}

pub fn is_mathml_in_text_point(tag: &str) -> bool {
    matches!(tag, "mglyph" | "malignmark")
}

pub fn is_svg_only_tag(tag: &str) -> bool {
    matches!(
        tag,
        "animate"
            | "animateMotion"
            | "animateTransform"
            | "circle"
            | "clipPath"
            | "defs"
            | "desc"
            | "discard"
            | "ellipse"
            | "feBlend"
            | "feColorMatrix"
            | "feComponentTransfer"
            | "feComposite"
            | "feConvolveMatrix"
            | "feDiffuseLighting"
            | "feDisplacementMap"
            | "feDistantLight"
            | "feDropShadow"
            | "feFlood"
            | "feFuncA"
            | "feFuncB"
            | "feFuncG"
            | "feFuncR"
            | "feGaussianBlur"
            | "feImage"
            | "feMerge"
            | "feMergeNode"
            | "feMorphology"
            | "feOffset"
            | "fePointLight"
            | "feSpecularLighting"
            | "feSpotLight"
            | "feTile"
            | "feTurbulence"
            | "filter"
            | "foreignObject"
            | "g"
            | "image"
            | "line"
            | "linearGradient"
            | "marker"
            | "mask"
            | "metadata"
            | "mpath"
            | "path"
            | "pattern"
            | "polygon"
            | "polyline"
            | "radialGradient"
            | "rect"
            | "set"
            | "stop"
            | "switch"
            | "symbol"
            | "text"
            | "textPath"
            | "tspan"
            | "use"
            | "view"
    )
}

pub fn is_mathml_only_tag(tag: &str) -> bool {
    matches!(
        tag,
        "annotation"
            | "annotation-xml"
            | "maction"
            | "menclose"
            | "merror"
            | "mfenced"
            | "mfrac"
            | "mglyph"
            | "mi"
            | "mlabeledtr"
            | "mmultiscripts"
            | "mn"
            | "mo"
            | "mover"
            | "mpadded"
            | "mphantom"
            | "mprescripts"
            | "mroot"
            | "mrow"
            | "ms"
            | "mspace"
            | "msqrt"
            | "mstyle"
            | "msub"
            | "msubsup"
            | "msup"
            | "mtable"
            | "mtd"
            | "mtext"
            | "mtr"
            | "munder"
            | "munderover"
            | "semantics"
    )
}

pub fn element_namespace(parent_ns: Option<Namespace>, tag: &str) -> Namespace {
    match parent_ns {
        None => {
            if tag == "svg" || is_svg_only_tag(tag) {
                Namespace::Svg
            } else if tag == "math" || is_mathml_only_tag(tag) {
                Namespace::Math
            } else {
                Namespace::Html
            }
        }
        Some(Namespace::Html) => {
            if tag == "svg" {
                Namespace::Svg
            } else if tag == "math" {
                Namespace::Math
            } else {
                Namespace::Html
            }
        }
        Some(Namespace::MathText) => {
            if is_mathml_in_text_point(tag) || tag == "math" {
                Namespace::Math
            } else if tag == "svg" {
                Namespace::Svg
            } else {
                Namespace::Html
            }
        }
        Some(Namespace::Svg) => Namespace::Svg,
        Some(Namespace::Math) => Namespace::Math,
    }
}

pub fn child_namespace(ns: Namespace, tag: &str, encoding: Option<&str>) -> Namespace {
    match ns {
        Namespace::Html | Namespace::MathText => {
            if tag == "svg" {
                Namespace::Svg
            } else if tag == "math" {
                Namespace::Math
            } else {
                Namespace::Html
            }
        }
        Namespace::Svg => {
            if is_svg_html_integration_point(tag) {
                Namespace::Html
            } else {
                Namespace::Svg
            }
        }
        Namespace::Math => {
            if is_mathml_text_integration_point(tag) {
                Namespace::MathText
            } else if tag == "annotation-xml" {
                if let Some(enc) = encoding {
                    if enc.eq_ignore_ascii_case("text/html")
                        || enc.eq_ignore_ascii_case("application/xhtml+xml")
                    {
                        return Namespace::Html;
                    }
                }
                Namespace::Math
            } else {
                Namespace::Math
            }
        }
    }
}

pub fn is_delegated_event(event: &str) -> bool {
    matches!(
        event,
        "click"
            | "input"
            | "change"
            | "keydown"
            | "keyup"
            | "submit"
            | "focusin"
            | "focusout"
            | "mousedown"
            | "mouseup"
    )
}

pub fn is_core_component(name: &str) -> bool {
    matches!(
        name,
        "ErrorBoundary" | "Suspense" | "Portal" | "Show" | "For" | "Switch" | "Match" | "Island"
    )
}

pub fn is_signal_creator(name: &str) -> bool {
    matches!(
        name,
        "useSignal"
            | "signal"
            | "computed"
            | "useComputed"
            | "useState"
            | "useReducer"
            | "createResource"
            | "useSWR"
            | "useQuery"
            | "useInfiniteQuery"
    )
}

pub fn is_pure_builtin_method(name: &str) -> bool {
    matches!(
        name,
        "toString"
            | "valueOf"
            | "toLowerCase"
            | "toUpperCase"
            | "trim"
            | "trimStart"
            | "trimEnd"
            | "slice"
            | "join"
            | "split"
            | "replace"
            | "replaceAll"
            | "concat"
            | "includes"
            | "indexOf"
            | "lastIndexOf"
            | "startsWith"
            | "endsWith"
            | "charAt"
            | "charCodeAt"
            | "toFixed"
            | "toPrecision"
            | "toExponential"
            | "toLocaleString"
            | "toLocaleLowerCase"
            | "toLocaleUpperCase"
            | "padStart"
            | "padEnd"
            | "repeat"
            | "at"
            | "flat"
            | "normalize"
    )
}

pub fn is_safe_global_object(name: &str) -> bool {
    matches!(
        name,
        "Math"
            | "JSON"
            | "Number"
            | "String"
            | "Boolean"
            | "Object"
            | "Array"
            | "Date"
            | "RegExp"
            | "Intl"
            | "parseInt"
            | "parseFloat"
            | "isNaN"
            | "isFinite"
            | "encodeURI"
            | "encodeURIComponent"
            | "decodeURI"
            | "decodeURIComponent"
    )
}

pub fn is_what_module_source(source: &str) -> bool {
    source == "what-framework"
        || source.starts_with("what-framework/")
        || source == "what-core"
        || source.starts_with("what-core/")
}

pub fn is_server_action_source(source: &str) -> bool {
    matches!(
        source,
        "what-framework/server" | "what-server" | "what-server/actions"
    )
}

pub fn is_namespace_neutral_text(text: &str) -> bool {
    !text.contains('&') && !text.contains('<')
}

pub fn raw_text_hazard(tag: &str, text: &str) -> bool {
    text.contains("</") || (tag == "script" && text.contains("<!--"))
}

pub fn encode_raw_text(tag: &str, text: &str) -> String {
    if !raw_text_hazard(tag, text) {
        return text.to_string();
    }
    let out = text.replace("</", "<\\/");
    if tag == "script" {
        out.replace("<!--", "\\u003C!--")
    } else {
        out
    }
}

pub fn escape_html(s: &str) -> String {
    if !s.bytes().any(|b| matches!(b, b'&' | b'<' | b'>' | b'"' | b'\'')) {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len() + 16);
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Decode JSX HTML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, `&nbsp;`, numeric refs).
/// Returns `None` if an unrecognized named HTML5 entity is encountered so caller can safely bail out.
pub fn decode_jsx_entities(s: &str) -> Option<String> {
    if !s.contains('&') {
        return Some(s.to_string());
    }
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(semi_rel) = bytes[i + 1..].iter().position(|&b| b == b';') {
                let entity = &s[i + 1..i + 1 + semi_rel];
                if !entity.is_empty()
                    && entity.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'#')
                {
                    if let Some(decoded) = decode_single_entity(entity) {
                        out.push(decoded);
                        i += semi_rel + 2;
                        continue;
                    } else {
                        return None;
                    }
                }
            }
        }
        let ch = s[i..].chars().next()?;
        out.push(ch);
        i += ch.len_utf8();
    }
    Some(out)
}

fn decode_single_entity(entity: &str) -> Option<char> {
    if let Some(num) = entity.strip_prefix('#') {
        let cp = if let Some(hex) = num.strip_prefix('x').or_else(|| num.strip_prefix('X')) {
            u32::from_str_radix(hex, 16).ok()?
        } else {
            num.parse::<u32>().ok()?
        };
        return char::from_u32(cp);
    }
    match entity {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        "nbsp" => Some('\u{00A0}'),
        "copy" => Some('\u{00A9}'),
        "reg" => Some('\u{00AE}'),
        "trade" => Some('\u{2122}'),
        "times" => Some('\u{00D7}'),
        "divide" => Some('\u{00F7}'),
        "ndash" => Some('\u{2013}'),
        "mdash" => Some('\u{2014}'),
        "hellip" => Some('\u{2026}'),
        "bull" => Some('\u{2022}'),
        "middot" => Some('\u{00B7}'),
        "laquo" => Some('\u{00AB}'),
        "raquo" => Some('\u{00BB}'),
        "lsquo" => Some('\u{2018}'),
        "rsquo" => Some('\u{2019}'),
        "ldquo" => Some('\u{201C}'),
        "rdquo" => Some('\u{201D}'),
        "larr" => Some('\u{2190}'),
        "uarr" => Some('\u{2191}'),
        "rarr" => Some('\u{2192}'),
        "darr" => Some('\u{2193}'),
        "check" => Some('\u{2713}'),
        _ => None,
    }
}

/// Checks if a direct HTML parent-child or ancestor-descendant nesting pair violates
/// `nesting.js` (so we bail out to Babel to throw its exact formatted `ERR_INVALID_HTML_NESTING`).
pub fn has_invalid_nesting(ancestors: &[(String, Namespace)], tag: &str, ns: Namespace) -> bool {
    if let Some((parent, parent_ns)) = ancestors.last() {
        if *parent_ns == Namespace::Html {
            if is_void_element(parent) || is_raw_text_element(parent) || is_text_only_element(parent)
            {
                return true;
            }
            // Table structure
            match parent.as_str() {
                "table" => {
                    if !matches!(
                        tag,
                        "caption" | "colgroup" | "thead" | "tbody" | "tfoot" | "script" | "style" | "template"
                    ) {
                        return true;
                    }
                }
                "colgroup" => {
                    if !matches!(tag, "col" | "template") {
                        return true;
                    }
                }
                "thead" | "tbody" | "tfoot" => {
                    if !matches!(tag, "tr" | "script" | "style" | "template") {
                        return true;
                    }
                }
                "tr" => {
                    if !matches!(tag, "td" | "th" | "script" | "style" | "template") {
                        return true;
                    }
                }
                "select" => {
                    if matches!(tag, "input" | "keygen" | "textarea" | "select") {
                        return true;
                    }
                }
                "optgroup" => {
                    if tag == "optgroup" {
                        return true;
                    }
                }
                "option" => {
                    if matches!(tag, "option" | "optgroup") {
                        return true;
                    }
                }
                _ => {}
            }
        }
        // Foreign content HTML parser breakout tags
        if parent_ns.is_foreign() && ns.is_foreign() {
            if matches!(
                tag,
                "b" | "big"
                    | "blockquote"
                    | "body"
                    | "br"
                    | "center"
                    | "code"
                    | "dd"
                    | "div"
                    | "dl"
                    | "dt"
                    | "em"
                    | "embed"
                    | "h1"
                    | "h2"
                    | "h3"
                    | "h4"
                    | "h5"
                    | "h6"
                    | "head"
                    | "hr"
                    | "i"
                    | "img"
                    | "li"
                    | "listing"
                    | "menu"
                    | "meta"
                    | "nobr"
                    | "ol"
                    | "p"
                    | "pre"
                    | "ruby"
                    | "s"
                    | "small"
                    | "span"
                    | "strong"
                    | "strike"
                    | "sub"
                    | "sup"
                    | "table"
                    | "tt"
                    | "u"
                    | "ul"
                    | "var"
            ) {
                return true;
            }
        }
    }

    if ns == Namespace::Html {
        // Check ancestor chain within HTML scope
        for (anc, anc_ns) in ancestors.iter().rev() {
            if *anc_ns != Namespace::Html {
                break;
            }
            if anc == "p"
                && matches!(
                    tag,
                    "address"
                        | "article"
                        | "aside"
                        | "blockquote"
                        | "details"
                        | "dialog"
                        | "dd"
                        | "div"
                        | "dl"
                        | "dt"
                        | "fieldset"
                        | "figcaption"
                        | "figure"
                        | "footer"
                        | "form"
                        | "h1"
                        | "h2"
                        | "h3"
                        | "h4"
                        | "h5"
                        | "h6"
                        | "header"
                        | "hgroup"
                        | "hr"
                        | "li"
                        | "main"
                        | "menu"
                        | "nav"
                        | "ol"
                        | "p"
                        | "pre"
                        | "search"
                        | "section"
                        | "table"
                        | "ul"
                )
            {
                return true;
            }
            if matches!(anc.as_str(), "h1" | "h2" | "h3" | "h4" | "h5" | "h6")
                && matches!(tag, "h1" | "h2" | "h3" | "h4" | "h5" | "h6")
            {
                return true;
            }
            if (anc == "a" && tag == "a")
                || (anc == "button" && tag == "button")
                || (anc == "form" && tag == "form")
                || (anc == "nobr" && tag == "nobr")
                || (anc == "select" && matches!(tag, "select" | "input" | "textarea"))
            {
                return true;
            }
            if anc == "li" && tag == "li" {
                return true;
            }
            if matches!(anc.as_str(), "dd" | "dt") && matches!(tag, "dd" | "dt") {
                return true;
            }
            if matches!(anc.as_str(), "ul" | "ol" | "menu" | "dl") {
                // Scope boundary for li/dd/dt
                if matches!(tag, "li" | "dd" | "dt") {
                    break;
                }
            }
        }
    }
    false
}
