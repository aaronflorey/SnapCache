export interface Env {
  MEDIA_BUCKET: R2Bucket;
  UPLOAD_API_KEY: string;
}

export type Bytes = Uint8Array<ArrayBufferLike>;
