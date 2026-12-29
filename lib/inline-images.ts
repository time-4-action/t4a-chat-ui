// Image types a browser may show in the page. Everything else, SVG included, is a download.
const INLINE_IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];

export const isInlineImage = (mimeType: string) => INLINE_IMAGE_TYPES.includes(mimeType);
