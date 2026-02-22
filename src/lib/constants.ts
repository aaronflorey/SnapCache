export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
export const MULTIPART_PART_SIZE = 8 * 1024 * 1024;
export const EDGE_TTL_SECONDS = 7 * 24 * 60 * 60;
export const EDGE_CACHE_CONTROL = `public, max-age=${EDGE_TTL_SECONDS}, immutable`;
export const EDGE_CDN_CACHE_CONTROL = `public, max-age=${EDGE_TTL_SECONDS}, s-maxage=${EDGE_TTL_SECONDS}, immutable`;

export const ADMIN_COOKIE_NAME = "snapcache_admin";
export const ADMIN_PAGE_SIZE = 20;
