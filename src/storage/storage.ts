/** Those of up to 1000 files that belong to something. */
export type KnownFiles = (keys: string[]) => Promise<Set<string>>;

/** How to send a large file: the first `partBytes` to the first URL and so on, with what is left at the end. */
export interface Transfer {
  id: string;
  partBytes: number;
  urls: string[];
}

export interface DownloadOptions {
  filename: string;
  expiresAt: number;
  /** For saving the file and not for playing it. */
  isSaved?: boolean;
}

export const dispositionOf = ({ filename, isSaved }: Omit<DownloadOptions, 'expiresAt'>) =>
  `${isSaved ? 'attachment' : 'inline'}; filename="${filename}"`;

/** Where uploads and videos live: a directory locally, an S3-style bucket when deployed. */
export interface Storage {
  /** A URL the client can PUT a file of exactly this size to, without other credentials. */
  uploadUrl(key: string, options: { bytes: number; expiresAt: number }): Promise<string>;
  downloadUrl(key: string, options: DownloadOptions): string;
  /** A URL for our own worker to get a file from. */
  sourceUrl(key: string, options: { expiresAt: number }): Promise<string>;
  /**
   * For our own worker to send a file of this size, which may be more than fits into one request. With the
   * `id` of an earlier transfer, it gets new URLs for that one, if the old ones no longer work.
   */
  startTransfer(
    key: string,
    options: { bytes: number; expiresAt: number; id?: string },
  ): Promise<Transfer>;
  /**
   * `etags` are what the answers to the parts had. Can be repeated. False if the storage doesn't know this
   * transfer anymore, so that the file has to be sent again.
   */
  finishTransfer(key: string, id: string, etags: string[]): Promise<boolean>;
  /** The first bytes of a file. None if it doesn't exist. */
  start(key: string, bytes: number): Promise<Buffer>;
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
  /**
   * Deletes unfinished uploads and files that belong to nothing, if last changed before then. `origin` is the name
   * of the database that `knownOf` asks. Throws if the files are those of another one.
   */
  deleteLeftovers(knownOf: KnownFiles, changedBefore: number, origin: string): Promise<void>;
}

/** Nothing is rendered below this. Uploads stop earlier, so that what is left is for videos. */
export const VIDEOS_KEEP_FREE_BYTES = 1e9;

/** What a key looks like. */
export const KEY = /^(uploads|videos)\/[\w-]+(\.mp4)?$/;
export const uploadKey = (uploadId: string) => `uploads/${uploadId}`;
/** By the name in `Render.video`. */
export const videoKey = (video: string) => `videos/${video}.mp4`;
