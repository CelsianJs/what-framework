//! Per-file compiler state, hygienic name/helper allocation, template dedup, and import emission.

use rustc_hash::{FxHashMap, FxHashSet};

use crate::patch::js_string_literal;
use crate::AutoSelectorRecord;

#[derive(Debug, Clone)]
pub enum SsrTemplateKind {
    /// 0 holes: `const _tmpl$0 = /* @__PURE__ */ _$ssr(["..."]);`
    Static(String),
    /// Holes without attr slots: `const _tmpl$0 = ["...", "..."];`
    Plain(Vec<String>),
    /// Holes with >=1 attr slot: `const _tmpl$0 = /* @__PURE__ */ _$ssrTemplate(["..."], [null, ["class", "class"]]);`
    WithSlots(Vec<String>, Vec<Option<SsrAttrSlot>>),
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SsrAttrSlot {
    pub kind: &'static str,
    pub attr: String,
    pub fn_idx: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct SsrTemplateDecl {
    pub name: String,
    pub kind: SsrTemplateKind,
}

#[derive(Debug, Clone)]
pub struct ExistingImportInfo {
    /// Byte position right before the closing `}` of named imports (if any), else None.
    pub insert_pos: Option<u32>,
    /// True if there is already at least one named specifier inside `{ ... }`.
    pub has_named: bool,
    pub existing_locals: FxHashSet<String>,
}

pub struct CompilerState {
    pub ssr: bool,
    pub hydratable: bool,
    pub production: bool,
    pub auto_selector: bool,
    pub framework_file: bool,

    // Hygienic naming
    pub used_names: FxHashSet<String>,
    counters: FxHashMap<&'static str, usize>,
    helper_names: FxHashMap<&'static str, String>,

    // DOM state
    pub templates: Vec<(String, u8, String)>,
    template_map: FxHashMap<(u8, String), String>,
    pub row_field_readers: Vec<(String, String)>,
    pub delegated_events: Vec<String>,
    delegated_set: FxHashSet<String>,
    pub needs_general_insert: bool,
    pub needs_general_map_array: bool,
    pub needs_lazy_props: bool,
    pub class_components: bool,
    pub makes_selects: bool,
    pub writes_xlink: bool,
    pub carries_fields: bool,
    pub auto_selectors: Vec<AutoSelectorRecord>,

    // SSR state
    pub ssr_templates: Vec<SsrTemplateDecl>,
    ssr_static_map: FxHashMap<String, String>,
    ssr_plain_map: FxHashMap<Vec<String>, String>,

    // Existing imports for clean merging
    pub existing_render_import: Option<ExistingImportInfo>,
    pub existing_core_import: Option<ExistingImportInfo>,
    pub existing_ssr_import: Option<ExistingImportInfo>,
}

impl CompilerState {
    pub fn new(
        ssr: bool,
        hydratable: bool,
        production: bool,
        auto_selector: bool,
        framework_file: bool,
    ) -> Self {
        Self {
            ssr,
            hydratable,
            production,
            auto_selector,
            framework_file,
            used_names: FxHashSet::default(),
            counters: FxHashMap::default(),
            helper_names: FxHashMap::default(),
            templates: Vec::new(),
            template_map: FxHashMap::default(),
            row_field_readers: Vec::new(),
            delegated_events: Vec::new(),
            delegated_set: FxHashSet::default(),
            needs_general_insert: false,
            needs_general_map_array: false,
            needs_lazy_props: false,
            class_components: false,
            makes_selects: false,
            writes_xlink: false,
            carries_fields: false,
            auto_selectors: Vec::new(),
            ssr_templates: Vec::new(),
            ssr_static_map: FxHashMap::default(),
            ssr_plain_map: FxHashMap::default(),
            existing_render_import: None,
            existing_core_import: None,
            existing_ssr_import: None,
        }
    }

    pub fn record_name(&mut self, name: &str) {
        self.used_names.insert(name.to_string());
    }

    pub fn unique_name(&mut self, prefix: &'static str) -> String {
        let mut n = *self.counters.get(prefix).unwrap_or(&0);
        loop {
            let candidate = format!("{prefix}{n}");
            n += 1;
            if !self.used_names.contains(&candidate) {
                self.counters.insert(prefix, n);
                self.used_names.insert(candidate.clone());
                return candidate;
            }
        }
    }

    pub fn helper(&mut self, name: &'static str) -> String {
        if let Some(existing) = self.helper_names.get(name) {
            return existing.clone();
        }
        let local = if !self.used_names.contains(name) {
            name.to_string()
        } else {
            let mut n = 2usize;
            loop {
                let candidate = format!("{name}{n}");
                if !self.used_names.contains(&candidate) {
                    break candidate;
                }
                n += 1;
            }
        };
        self.used_names.insert(local.clone());
        self.helper_names.insert(name, local.clone());
        local
    }

    pub fn has_helper(&self, name: &str) -> bool {
        self.helper_names.contains_key(name)
    }

    pub fn what_builds_dom(&self) -> bool {
        !self.ssr && (self.has_helper("_$template") || self.has_helper("_$createComponent"))
    }

    pub fn get_or_create_template(&mut self, html: String, flag: u8) -> String {
        let key = (flag, html.clone());
        if let Some(existing) = self.template_map.get(&key) {
            return existing.clone();
        }
        let name = self.unique_name("_tmpl$");
        self.helper("_$template");
        self.template_map.insert(key, name.clone());
        self.templates.push((name.clone(), flag, html));
        name
    }

    pub fn register_delegated_event(&mut self, event: &str) {
        if self.delegated_set.insert(event.to_string()) {
            self.delegated_events.push(event.to_string());
        }
    }

    pub fn add_row_field_reader(&mut self, expr: String) -> String {
        let name = self.unique_name("_f$");
        self.row_field_readers.push((name.clone(), expr));
        name
    }

    pub fn get_or_create_ssr_static(&mut self, html: String) -> String {
        if let Some(existing) = self.ssr_static_map.get(&html) {
            return existing.clone();
        }
        let name = self.unique_name("_tmpl$");
        self.helper("_$ssr");
        self.ssr_static_map.insert(html.clone(), name.clone());
        self.ssr_templates.push(SsrTemplateDecl {
            name: name.clone(),
            kind: SsrTemplateKind::Static(html),
        });
        name
    }

    pub fn get_or_create_ssr_plain(&mut self, parts: Vec<String>) -> String {
        if let Some(existing) = self.ssr_plain_map.get(&parts) {
            return existing.clone();
        }
        let name = self.unique_name("_tmpl$");
        self.ssr_plain_map.insert(parts.clone(), name.clone());
        self.ssr_templates.push(SsrTemplateDecl {
            name: name.clone(),
            kind: SsrTemplateKind::Plain(parts),
        });
        name
    }

    pub fn create_ssr_with_slots(
        &mut self,
        parts: Vec<String>,
        slots: Vec<Option<SsrAttrSlot>>,
    ) -> String {
        let name = self.unique_name("_tmpl$");
        self.helper("_$ssrTemplate");
        self.ssr_templates.push(SsrTemplateDecl {
            name: name.clone(),
            kind: SsrTemplateKind::WithSlots(parts, slots),
        });
        name
    }

    /// Exact DOM render export specialization matching `babel/dom.js:3147-3221`.
    fn render_export_name(&self, key: &'static str) -> &'static str {
        match key {
            "_$template" => {
                if self.hydratable {
                    "_$htemplate"
                } else {
                    "_$template"
                }
            }
            "_$insert" => {
                if self.needs_general_insert {
                    "insert"
                } else {
                    "_$reactive"
                }
            }
            "_$mapArray" => {
                if self.needs_general_map_array {
                    "mapArray"
                } else {
                    "_$mapKeyed"
                }
            }
            "_$createComponent" => {
                if self.hydratable {
                    if self.class_components {
                        "_$hcreateComponent"
                    } else {
                        "_$hcreateFn"
                    }
                } else if self.needs_lazy_props {
                    if self.class_components {
                        "_$createComponent"
                    } else {
                        "_$createLazyFn"
                    }
                } else if self.class_components {
                    "_$createLeaf"
                } else {
                    "_$createFn"
                }
            }
            "_$effect" => "effect",
            "_$createSelector" => "createSelector",
            "_$untrack" => "untrack",
            "_$setClass" => "setClass",
            "_$className" => "className",
            "_$setClassList" => "setClassList",
            "_$applyRef" => "applyRef",
            "_$setStyle" => "setStyle",
            "_$setAttr" => "setAttr",
            "_$setChecked" => "setChecked",
            "_$delegateEvents" => "delegateEvents",
            "_$on" => "on",
            other => other,
        }
    }

    /// Emit DOM top-of-file prologue (and optional import-merge patch).
    pub fn emit_dom_prologue(&mut self) -> (String, Option<(u32, String)>) {
        // Check module-level flags
        if self.makes_selects {
            self.helper("_$selects");
        }
        if self.writes_xlink {
            self.helper("_$xlink");
        }
        if self.carries_fields {
            self.helper("_$carryFields");
        }

        let mut delegate_block = String::new();
        if !self.delegated_events.is_empty() {
            let delegated_flag = self.helper("_$delegated$");
            let delegate_fn = self.helper("_$delegate$");
            let own_fn = self.helper("_$own");
            let has_change = self.delegated_events.iter().any(|e| e == "change");
            let other_events: Vec<String> = self
                .delegated_events
                .iter()
                .filter(|e| e.as_str() != "change")
                .cloned()
                .collect();
            let delegate_events_fn = if !other_events.is_empty() {
                Some(self.helper("_$delegateEvents"))
            } else {
                None
            };
            let changes_fn = if has_change {
                Some(self.helper("_$changes"))
            } else {
                None
            };
            delegate_block.push_str(&format!(
                "let {delegated_flag} = false;\nfunction {delegate_fn}(el) {{\n  {own_fn}(el);\n  if ({delegated_flag}) return;\n  {delegated_flag} = true;\n"
            ));
            if let Some(de) = delegate_events_fn {
                let list: Vec<String> = other_events.iter().map(|e| js_string_literal(e)).collect();
                delegate_block.push_str(&format!("  {de}([{}]);\n", list.join(", ")));
            }
            if let Some(ch) = changes_fn {
                delegate_block.push_str(&format!("  {ch}();\n"));
            }
            delegate_block.push_str("}\n");
        }

        // Exact RENDER_IMPORTS order matching babel/dom.js:3147-3208
        const RENDER_ORDER: &[&str] = &[
            "_$template",
            "_$insert",
            "_$mapArray",
            "_$item",
            "_$field",
            "_$hfield",
            "_$plain",
            "_$hplain",
            "_$rowFields",
            "_$propField",
            "_$effect",
            "_$createSelector",
            "_$untrack",
            "_$setClass",
            "_$className",
            "_$setClassList",
            "_$applyRef",
            "_$setStyle",
            "_$setAttr",
            "_$setValue",
            "_$setChecked",
            "_$setProp",
            "_$retype",
            "_$spread",
            "_$spreads",
            "_$xlink",
            "_$controlled",
            "_$memo",
            "_$lazyMemo",
            "_$keyed",
            "_$createComponent",
            "_$Island",
            "_$componentVNode",
            "_$hcomponentVNode",
            "_$delegateEvents",
            "_$changes",
            "_$own",
            "_$on",
            "_$claim",
            "_$next",
            "_$control",
            "_$claimControl",
            "_$skip",
            "_$hole",
            "_$exit",
            "_$outside",
            "_$members",
            "_$member",
            "_$slots",
            "_$place",
            "_$merge",
            "_$marked",
            "_$omit",
            "_$inNs",
            "_$selects",
            "_$carryFields",
        ];

        let mut specifiers: Vec<String> = Vec::new();
        for &key in RENDER_ORDER {
            if let Some(local) = self.helper_names.get(key) {
                if let Some(info) = &self.existing_render_import {
                    if info.existing_locals.contains(local) {
                        continue;
                    }
                }
                let exported = self.render_export_name(key);
                if exported == local {
                    specifiers.push(local.clone());
                } else {
                    specifiers.push(format!("{exported} as {local}"));
                }
            }
        }

        let mut import_merge: Option<(u32, String)> = None;
        let mut new_import = String::new();
        if !specifiers.is_empty() {
            if let Some(info) = &self.existing_render_import {
                if let Some(pos) = info.insert_pos {
                    let prefix = if info.has_named { ", " } else { " " };
                    import_merge = Some((pos, format!("{prefix}{}", specifiers.join(", "))));
                } else {
                    new_import = format!(
                        "import {{ {} }} from \"what-framework/render\";\n",
                        specifiers.join(", ")
                    );
                }
            } else {
                new_import = format!(
                    "import {{ {} }} from \"what-framework/render\";\n",
                    specifiers.join(", ")
                );
            }
        }

        let mut prologue = String::new();
        prologue.push_str(&delegate_block);
        prologue.push_str(&new_import);

        let tmpl_helper = self
            .helper_names
            .get("_$template")
            .cloned()
            .unwrap_or_else(|| "_$template".to_string());
        for (var_name, flag, html) in &self.templates {
            if *flag != 0 {
                prologue.push_str(&format!(
                    "const {var_name} = /* @__PURE__ */ {tmpl_helper}({}, {flag});\n",
                    js_string_literal(html)
                ));
            } else {
                prologue.push_str(&format!(
                    "const {var_name} = /* @__PURE__ */ {tmpl_helper}({});\n",
                    js_string_literal(html)
                ));
            }
        }

        for (var_name, body) in &self.row_field_readers {
            prologue.push_str(&format!("const {var_name} = {body};\n"));
        }

        if self.carries_fields {
            if let Some(h) = self.helper_names.get("_$carryFields") {
                prologue.push_str(&format!("{h}();\n"));
            }
        }
        if self.writes_xlink {
            if let Some(h) = self.helper_names.get("_$xlink") {
                prologue.push_str(&format!("{h}();\n"));
            }
        }
        if self.makes_selects {
            if let Some(h) = self.helper_names.get("_$selects") {
                prologue.push_str(&format!("{h}();\n"));
            }
        }

        (prologue, import_merge)
    }

    pub fn emit_ssr_prologue(&self) -> (String, Option<(u32, String)>) {
        const SSR_ORDER: &[(&str, &str)] = &[
            ("_$ssr", "ssr"),
            ("_$ssrForeign", "ssrForeign"),
            ("_$ssrRow", "ssrRow"),
            ("_$ssrText", "ssrText"),
            ("_$ssrList", "ssrList"),
            ("_$ssrFor", "ssrFor"),
            ("_$ssrTemplate", "ssrTemplate"),
            ("_$ssrElement", "ssrElement"),
            ("_$ssrRawText", "ssrRawText"),
            ("_$ssrComponent", "ssrComponent"),
            ("_$ssrLeaf", "ssrLeaf"),
            ("_$ssrFragment", "ssrFragment"),
            ("_$ssrIsland", "ssrIsland"),
        ];

        let mut specifiers: Vec<String> = Vec::new();
        for &(key, exported) in SSR_ORDER {
            if let Some(local) = self.helper_names.get(key) {
                if let Some(info) = &self.existing_ssr_import {
                    if info.existing_locals.contains(local) {
                        continue;
                    }
                }
                if exported == local {
                    specifiers.push(local.clone());
                } else {
                    specifiers.push(format!("{exported} as {local}"));
                }
            }
        }

        let mut import_merge: Option<(u32, String)> = None;
        let mut prologue = String::new();
        if !specifiers.is_empty() {
            if let Some(info) = &self.existing_ssr_import {
                if let Some(pos) = info.insert_pos {
                    let prefix = if info.has_named { ", " } else { " " };
                    import_merge = Some((pos, format!("{prefix}{}", specifiers.join(", "))));
                } else {
                    prologue.push_str(&format!(
                        "import {{ {} }} from \"what-framework/ssr-runtime\";\n",
                        specifiers.join(", ")
                    ));
                }
            } else {
                prologue.push_str(&format!(
                    "import {{ {} }} from \"what-framework/ssr-runtime\";\n",
                    specifiers.join(", ")
                ));
            }
        }

        let ssr_fn = self
            .helper_names
            .get("_$ssr")
            .cloned()
            .unwrap_or_else(|| "_$ssr".to_string());
        let ssr_tmpl_fn = self
            .helper_names
            .get("_$ssrTemplate")
            .cloned()
            .unwrap_or_else(|| "_$ssrTemplate".to_string());

        for decl in &self.ssr_templates {
            match &decl.kind {
                SsrTemplateKind::Static(html) => {
                    prologue.push_str(&format!(
                        "const {} = /* @__PURE__ */ {ssr_fn}([{}]);\n",
                        decl.name,
                        js_string_literal(html)
                    ));
                }
                SsrTemplateKind::Plain(parts) => {
                    let items: Vec<String> = parts.iter().map(|p| js_string_literal(p)).collect();
                    prologue.push_str(&format!("const {} = [{}];\n", decl.name, items.join(", ")));
                }
                SsrTemplateKind::WithSlots(parts, slots) => {
                    let items: Vec<String> = parts.iter().map(|p| js_string_literal(p)).collect();
                    let slot_items: Vec<String> = slots
                        .iter()
                        .map(|s| match s {
                            None => "null".to_string(),
                            Some(slot) => match slot.fn_idx {
                                Some(idx) => format!(
                                    "[{}, {}, {idx}]",
                                    js_string_literal(slot.kind),
                                    js_string_literal(&slot.attr)
                                ),
                                None => format!(
                                    "[{}, {}]",
                                    js_string_literal(slot.kind),
                                    js_string_literal(&slot.attr)
                                ),
                            },
                        })
                        .collect();
                    prologue.push_str(&format!(
                        "const {} = /* @__PURE__ */ {ssr_tmpl_fn}([{}], [{}]);\n",
                        decl.name,
                        items.join(", "),
                        slot_items.join(", ")
                    ));
                }
            }
        }

        (prologue, import_merge)
    }
}
