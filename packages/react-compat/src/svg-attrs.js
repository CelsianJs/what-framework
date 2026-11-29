// camelCase React SVG prop → correct kebab/colon SVG attribute name.
// Covers the presentation/text/clip attributes charting libs (recharts) emit,
// and the font and rendering attributes recharts puts on <text>, axes, ticks
// and legends: each is its camelCase name in kebab case. SVG keeps an
// attribute's case, and only lowercase `tabindex` makes an SVG element
// focusable (recharts' surface takes tabIndex). The runtime, the server's
// markup and translated components' host elements write them (runtime.js,
// markup.js, translated.js).
/** @type {Record<string, string>} */
export const SVG_ATTR_MAP = { tabIndex: 'tabindex' };
for (const name of ('strokeWidth strokeDasharray strokeDashoffset strokeLinecap strokeLinejoin strokeMiterlimit strokeOpacity fillOpacity fillRule clipPath clipRule stopColor stopOpacity textAnchor dominantBaseline alignmentBaseline baselineShift colorInterpolation colorInterpolationFilters floodColor floodOpacity letterSpacing wordSpacing pointerEvents shapeRendering vectorEffect paintOrder markerStart markerMid markerEnd fontSize fontFamily fontWeight fontStyle fontVariant fontStretch textRendering imageRendering writingMode lightingColor').split(' ')) {
  SVG_ATTR_MAP[name] = name.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}
