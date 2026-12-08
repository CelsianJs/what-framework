//! Native Rust/OXC compiler backend for What Framework (`what-compiler`).
//!
//! Exposes `compile(code, options)` and `compileBatch(inputs, options)` via NAPI-RS.
//! Uses OXC 0.162 (`oxc_parser` + `oxc_semantic`) with arena allocation and returns an explicit
//! `{ handled: false, reason }` signal for any unsupported construct so `what-compiler` falls
//! back cleanly to Babel with zero silent miscompilation.

mod analysis;
mod dom;
mod markup;
mod patch;
mod reactivity;
mod ssr;
mod state;
mod tables;

use napi_derive::napi;
use oxc_allocator::Allocator;
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::SourceType;

use crate::analysis::analyze_program;
use crate::dom::DomLowerer;
use crate::patch::collect_ts_strip_spans;
use crate::ssr::SsrLowerer;
use crate::state::CompilerState;

#[napi(object)]
#[derive(Debug, Clone, Default)]
pub struct CompileOptions {
    pub filename: Option<String>,
    /// "dom" (default) or "ssr"
    pub generate: Option<String>,
    pub hydratable: Option<bool>,
    pub production: Option<bool>,
    pub dev_metadata: Option<bool>,
    pub auto_selector: Option<bool>,
    pub source_maps: Option<bool>,
    pub framework_file: Option<bool>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct AutoSelectorRecord {
    pub source: String,
    pub comparison: String,
    pub line: u32,
    pub column: u32,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct CompileResult {
    /// True when compiled natively; false when caller must fall back to Babel.
    pub handled: bool,
    /// Short diagnostic code when handled == false.
    pub reason: Option<String>,
    pub code: Option<String>,
    pub map: Option<String>,
    pub what_builds_dom: bool,
    pub auto_selectors: Vec<AutoSelectorRecord>,
}

#[napi(object)]
#[derive(Debug, Clone)]
pub struct BatchInput {
    pub code: String,
    pub filename: String,
}

fn bail(reason: &str) -> CompileResult {
    CompileResult {
        handled: false,
        reason: Some(reason.to_string()),
        code: None,
        map: None,
        what_builds_dom: false,
        auto_selectors: Vec::new(),
    }
}

pub fn compile_internal(code: &str, opts: &CompileOptions) -> CompileResult {
    let generate = opts.generate.as_deref().unwrap_or("dom");
    let is_ssr = match generate {
        "dom" => false,
        "ssr" => true,
        _ => return bail("unknown_generate"),
    };
    let hydratable = !is_ssr && opts.hydratable.unwrap_or(false);
    let production = opts.production.unwrap_or(false);
    let dev_metadata = opts.dev_metadata.unwrap_or(false);
    let auto_selector = opts.auto_selector.unwrap_or(true);
    let source_maps = opts.source_maps.unwrap_or(false);
    let framework_file = opts.framework_file.unwrap_or(false);
    let filename = opts.filename.as_deref().unwrap_or("module.jsx");

    // Sound option-level bailouts
    if dev_metadata && !production {
        return bail("dev_metadata");
    }
    if source_maps && code.contains("sourceMappingURL") {
        return bail("input_source_map");
    }

    // Choose SourceType: always enable JSX + ESM; enable TS for .ts/.tsx/.mts/.cts
    let clean_file = filename.split(['?', '#']).next().unwrap_or(filename);
    let is_ts = clean_file.ends_with(".tsx")
        || clean_file.ends_with(".ts")
        || clean_file.ends_with(".mts")
        || clean_file.ends_with(".cts");
    let source_type = if is_ts {
        SourceType::tsx()
    } else {
        SourceType::jsx()
    };

    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, code, source_type).parse();
    if !parsed.diagnostics.is_empty() {
        return bail("parse_error");
    }
    let program = &parsed.program;

    // Collect TypeScript type-stripping spans (or bail on runtime TS like enum/namespace)
    let ts_erasures = if is_ts {
        match collect_ts_strip_spans(program, code) {
            Ok(spans) => spans,
            Err(reason) => return bail(reason),
        }
    } else {
        Vec::new()
    };

    // Build semantic scope & symbol tables
    let sem_ret = SemanticBuilder::new().with_build_nodes(true).build(program);
    let semantic = &sem_ret.semantic;

    let mut state = CompilerState::new(is_ssr, hydratable, production, auto_selector, framework_file);
    let analysis = match analyze_program(program, semantic, code, &mut state) {
        Ok(a) => a,
        Err(reason) => return bail(reason),
    };

    // No JSX and no TS stripping -> untouched module (fast return)
    if !analysis.has_jsx && ts_erasures.is_empty() {
        return CompileResult {
            handled: true,
            reason: None,
            code: Some(code.to_string()),
            map: None,
            what_builds_dom: false,
            auto_selectors: Vec::new(),
        };
    }

    if is_ssr {
        let mut lowerer = SsrLowerer::new(code, semantic, &analysis, &mut state, ts_erasures);
        if let Err(reason) = lowerer.lower_program(program) {
            return bail(reason);
        }
        let (prologue, import_merge) = lowerer.state.emit_ssr_prologue();
        if let Some((pos, text)) = import_merge {
            lowerer.patches.insert(pos, text);
        }
        if !prologue.is_empty() {
            lowerer.patches.insert(0, prologue);
        }
        let (out_code, out_map) =
            lowerer
                .patches
                .apply_with_sourcemap(code, clean_file, source_maps);
        CompileResult {
            handled: true,
            reason: None,
            code: Some(out_code),
            map: out_map,
            what_builds_dom: false,
            auto_selectors: Vec::new(),
        }
    } else {
        let mut lowerer = DomLowerer::new(code, semantic, &analysis, &mut state, ts_erasures);
        if let Err(reason) = lowerer.lower_program(program) {
            return bail(reason);
        }
        let (prologue, import_merge) = lowerer.state.emit_dom_prologue();
        let what_builds_dom = lowerer.state.what_builds_dom();
        let auto_selectors = std::mem::take(&mut lowerer.state.auto_selectors);
        if let Some((pos, text)) = import_merge {
            lowerer.patches.insert(pos, text);
        }
        if !prologue.is_empty() {
            lowerer.patches.insert(0, prologue);
        }
        let (out_code, out_map) =
            lowerer
                .patches
                .apply_with_sourcemap(code, clean_file, source_maps);
        CompileResult {
            handled: true,
            reason: None,
            code: Some(out_code),
            map: out_map,
            what_builds_dom,
            auto_selectors,
        }
    }
}

#[napi(catch_unwind)]
pub fn compile(code: String, options: Option<CompileOptions>) -> CompileResult {
    let opts = options.unwrap_or_default();
    compile_internal(&code, &opts)
}

#[napi(catch_unwind)]
pub fn compile_batch(
    inputs: Vec<BatchInput>,
    options: Option<CompileOptions>,
) -> Vec<CompileResult> {
    use rayon::prelude::*;
    let base_opts = options.unwrap_or_default();
    inputs
        .into_par_iter()
        .map(|item| {
            let mut opts = base_opts.clone();
            opts.filename = Some(item.filename);
            compile_internal(&item.code, &opts)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compiles_card_dom() {
        let src = r#"export function Card(props) {
  return (
    <section class={`card ${props.tone || ''}`}>
      <header class="card-head"><h3>{props.title}</h3>{props.badge}</header>
      <div class="card-body">{props.children}</div>
    </section>
  );
}"#;
        let res = compile_internal(
            src,
            &CompileOptions {
                filename: Some("Card.jsx".into()),
                generate: Some("dom".into()),
                production: Some(true),
                ..Default::default()
            },
        );
        assert!(res.handled, "reason={:?}", res.reason);
        let code = res.code.unwrap();
        assert!(code.contains("_$template(\"<section><header class=card-head><h3></h3></header><div class=card-body>\")"));
        assert!(code.contains("_$place(props, \"title\")"));
        assert!(code.contains("_$place(props, \"badge\")"));
        assert!(code.contains("_$place(props, \"children\")"));
        assert!(res.what_builds_dom);
    }

    #[test]
    fn compiles_list_dom() {
        let src = r#"export function List(props) {
  return <ul class="list">{props.items.map((item) => <li key={item.id}>{item.text}</li>)}</ul>;
}"#;
        let res = compile_internal(
            src,
            &CompileOptions {
                filename: Some("List.jsx".into()),
                generate: Some("dom".into()),
                production: Some(true),
                ..Default::default()
            },
        );
        assert!(res.handled, "reason={:?}", res.reason);
        let code = res.code.unwrap();
        assert!(code.contains("_$mapKeyed as _$mapArray"));
        assert!(code.contains("_$field("));
        assert!(code.contains("const _f$0 = r => r.text;"));
    }

    #[test]
    fn compiles_ssr_basic() {
        let src = r#"export function Page(props) {
  return <main><h1>{props.title}</h1><p>{props.body()}</p></main>;
}"#;
        let res = compile_internal(
            src,
            &CompileOptions {
                filename: Some("Page.jsx".into()),
                generate: Some("ssr".into()),
                production: Some(true),
                ..Default::default()
            },
        );
        assert!(res.handled, "reason={:?}", res.reason);
        let code = res.code.unwrap();
        assert!(code.contains("what-framework/ssr-runtime"));
        assert!(code.contains("_$ssr("));
        assert!(!res.what_builds_dom);
    }

    #[test]
    fn compiles_tsx_type_strip() {
        let src = r#"type Props = { name: string };
export function Hello(props: Props) { return <p class="hello">Hello {props.name}</p>; }"#;
        let res = compile_internal(
            src,
            &CompileOptions {
                filename: Some("Hello.tsx".into()),
                generate: Some("dom".into()),
                production: Some(true),
                source_maps: Some(true),
                ..Default::default()
            },
        );
        assert!(res.handled, "reason={:?}", res.reason);
        let code = res.code.unwrap();
        assert!(!code.contains("type Props"));
        assert!(!code.contains(": Props"));
        assert!(res.map.is_some());
    }
}
