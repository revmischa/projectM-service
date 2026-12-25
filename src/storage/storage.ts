/** Where uploads and videos live: a directory locally, an S3-style bucket when deployed. */
export interface Storage {
  /** A URL the client can PUT the file to, without other credentials. */
  uploadUrl(key: string, options: { maxBytes: number; expiresAt: number }): string;
  downloadUrl(key: string, options: { filename: string; expiresAt: number }): string;
  exists(key: string): Promise<boolean>;
  /** In bytes. 0 if it doesn't exist. */
  size(key: string): Promise<number>;
  /** Copies the object to a local file. */
  fetch(key: string, path: string): Promise<void>;
  /** Moves a local file into storage. */
  store(key: string, path: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** Whether there is room for another video of this size, and some to spare. */
  hasRoom(videoBytes: number): Promise<boolean>;
  /** Deletes unfinished uploads and files that belong to nothing, if last changed before then. */
  deleteLeftovers(isKnown: (key: string) => Promise<boolean>, changedBefore: number): Promise<void>;
}

/** Nothing is rendered below this. Uploads stop earlier, so that what is left is for videos. */
export const VIDEOS_KEEP_FREE_BYTES = 1e9;

export const uploadKey = (uploadId: string) => `uploads/${uploadId}`;
export const videoKey = (renderId: string) => `videos/${renderId}.mp4`;
/** Until it is finished, a video belongs to one worker, so that another can't replace it. */
export const pendingVideoKey = (renderId: string, owner: string) =>
  videoKey(`${renderId}--${owner}`);
