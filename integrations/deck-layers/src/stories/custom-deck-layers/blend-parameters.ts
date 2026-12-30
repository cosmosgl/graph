/**
 * Premultiplied-style alpha blending with depth writes disabled: points and
 * links are drawn back-to-front by layer order, never by depth.
 *
 * Deck combines these layer defaults with overrides from the current pass.
 * Forward getModelDrawOptions() on every draw so picking uses Deck's blending.
 *
 * Declare the default with `compare: 2`, like the base layer does — a plain
 * object default would drop deep comparison, and every new-but-equal
 * `parameters` object from the caller would count as a prop change.
 */
export const BLEND_PARAMETERS = {
  depthWriteEnabled: false,
  depthCompare: 'always',
  blend: true,
  blendColorOperation: 'add',
  blendColorSrcFactor: 'src-alpha',
  blendColorDstFactor: 'one-minus-src-alpha',
  blendAlphaOperation: 'add',
  blendAlphaSrcFactor: 'one',
  blendAlphaDstFactor: 'one-minus-src-alpha',
} as const
