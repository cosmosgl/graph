export type SelectionRect = [[number, number], [number, number]]
export type SelectionPolygon = [number, number][]
export type SelectionArea = { rect: SelectionRect } | { polygon: SelectionPolygon }
