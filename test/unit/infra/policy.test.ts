import { describe, expect, it } from 'vitest';
import { filesPolicy } from '../../../infra/policy.ts';
import { foldersOf } from '../../../infra/release.ts';
import { smallSite } from './cloudfront.ts';

const [PROD, DEV] = ['111122223333', '444455556666'];
const ARN = 'arn:aws:s3:::files';
const policy = (dev: string) => filesPolicy({ bucket: 'files', prod: PROD, dev });

describe('the policy of the bucket', () => {
  it('lets the sites of both accounts read what a release has, and no notes', () => {
    const [read, list] = policy(DEV);
    expect(read).toMatchObject({
      Principal: { Service: 'cloudfront.amazonaws.com' },
      Condition: {
        ArnLike: {
          'aws:SourceArn': [PROD, DEV].map((id) => `arn:aws:cloudfront::${id}:distribution/*`),
        },
      },
    });
    expect(list?.Resource).toEqual([ARN]);
    const folders = foldersOf(smallSite().release).map((folder) => folder.split('/')[0]);
    const expected = [...new Set(folders)].map((folder) => `${ARN}/${folder}/*`);
    expect(read?.Resource.toSorted()).toEqual(expected.sort());
  });

  it('names nobody else when both stages are in one account', () => {
    expect(policy(PROD).map(({ Sid }) => Sid)).toEqual(['SitesRead', 'SitesList']);
  });

  it('lets another account add files, and never replace or delete any', () => {
    const others = policy(DEV).filter(({ Principal }) => 'AWS' in Principal);
    for (const { Principal } of others)
      expect(Principal).toEqual({ AWS: `arn:aws:iam::${DEV}:root` });
    const actions = new Set(others.flatMap(({ Action }) => Action));
    expect([...actions].sort()).toEqual(['s3:GetObject', 's3:ListBucket', 's3:PutObject']);
    const freely = others.filter(
      (statement) => statement.Action.includes('s3:PutObject') && !('Condition' in statement),
    );
    expect(freely.flatMap(({ Resource }) => Resource)).toEqual([`${ARN}/stages/dev/*`]);
  });
});
