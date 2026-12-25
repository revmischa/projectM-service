import { notesOf } from './commands.ts';
import { FOLDERS } from './release.ts';

export interface FilesPlace {
  bucket: string;
  /** The accounts of the two stages, which may be the same. */
  prod: string;
  dev: string;
}

/**
 * Who may do what with the files, besides the account that has them. CloudFront reads what a site
 * shows. A `dev` in another account can add files, but can't replace or delete any. It changes
 * nothing but its own notes.
 */
export function filesPolicy({ bucket, prod, dev }: FilesPlace) {
  const arn = `arn:aws:s3:::${bucket}`;
  const files = FOLDERS.map((folder) => `${arn}/${folder}/*`);
  const accounts = [...new Set([prod, dev])];
  const sites = {
    Effect: 'Allow' as const,
    Principal: { Service: 'cloudfront.amazonaws.com' },
    // By account, since `dev` gets another address each time it is made.
    Condition: {
      ArnLike: {
        'aws:SourceArn': accounts.map((account) => `arn:aws:cloudfront::${account}:distribution/*`),
      },
    },
  };
  const statements = [
    { ...sites, Sid: 'SitesRead', Action: ['s3:GetObject'], Resource: files },
    // Without this, S3 answers 403 for what isn't there. No address leads to the list itself.
    { ...sites, Sid: 'SitesList', Action: ['s3:ListBucket'], Resource: [arn] },
  ];
  if (dev === prod) return statements;
  const other = { Effect: 'Allow' as const, Principal: { AWS: `arn:aws:iam::${dev}:root` } };
  const add = { ...other, Action: ['s3:PutObject'], Resource: files };
  return [
    ...statements,
    { ...other, Sid: 'DevReads', Action: ['s3:GetObject'], Resource: [`${arn}/*`] },
    { ...other, Sid: 'DevLists', Action: ['s3:ListBucket'], Resource: [arn] },
    // `--no-overwrite` sends this header, and S3 then refuses a name that is taken.
    { ...add, Sid: 'DevAdds', Condition: { Null: { 's3:if-none-match': 'false' } } },
    // The parts of a large file, which can't have the header. Finishing it needs it again.
    {
      ...add,
      Sid: 'DevAddsParts',
      Condition: { Bool: { 's3:ObjectCreationOperation': 'false' } },
    },
    {
      ...other,
      Sid: 'DevNotes',
      Action: ['s3:PutObject'],
      Resource: [`${arn}/${notesOf('dev').all}`],
    },
  ];
}
