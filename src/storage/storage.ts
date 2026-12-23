/** Where uploads and videos live: a directory locally, an S3-style bucket when deployed. */
export interface Storage {
  /** A URL the client can PUT the file to, without other credentials. */
  uploadUrl(key: string, options: { maxBytes: number; expiresAt: number }): string;
  downloadUrl(key: string, options: { filename: string; expiresAt: number }): string;
  exists(key: string): Promise<boolean>;
  /** Copies the object to a local file. */
  fetch(key: string, path: string): Promise<void>;
  /** Moves a local file into storage. */
  store(key: string, path: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export const uploadKey = (uploadId: string) => `uploads/${uploadId}`;
export const videoKey = (renderId: string) => `videos/${renderId}.mp4`;
