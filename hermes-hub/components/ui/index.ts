/**
 * Shared UI primitives — "tonal layering, no hairlines".
 * Styles live in app/styles/ui.css (global classes prefixed ui-), so the same
 * look is reachable from legacy markup by class name. Prefer these components
 * for anything new; migrate old markup to them when a file is already open.
 */
export { Panel, Well, PanelBand, Stack, Inline, Note } from "./panel";
export { Tile, TileList, StatusDot } from "./tile";
export { SegmentedTabs, type SegmentedItem } from "./segmented-tabs";
export { SectionHeader, CollapsibleSectionHeader } from "./section-header";
export { SearchField, SelectField, TextField, TextAreaField, FieldStack, Toolbar } from "./fields";
export { Pill, StatTiles, EmptyState, KeyValueList, type PillTone } from "./status";
