import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { isoCBOR } from '@simplewebauthn/server/helpers';

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest();
const text = (data: Uint8Array | string) => Buffer.from(data as string).toString('base64url');
/** Present and verified. */
const FLAGS = 0x05;
const HAS_CREDENTIAL = 0x40;

/** Makes one passkey and signs with it, like the browser and the device together. */
export function authenticator(origin: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x = '', y = '' } = publicKey.export({ format: 'jwk' });
  const id = randomBytes(16);
  const passkey = { id: text(id), origin, rpId: new URL(origin).hostname, user: '', counter: 0 };

  const clientData = (type: string, challenge: string) =>
    Buffer.from(JSON.stringify({ type, challenge, origin: passkey.origin, crossOrigin: false }));
  const authenticatorData = (flags: number) => {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(++passkey.counter);
    return Buffer.concat([sha256(passkey.rpId), Buffer.from([flags]), counter]);
  };
  const credential = () => ({
    ...{ id: passkey.id, rawId: passkey.id, type: 'public-key' as const },
    clientExtensionResults: {},
  });

  return Object.assign(passkey, {
    /** Answers navigator.credentials.create(). */
    create(options: { challenge: string; user: { id: string } }): RegistrationResponseJSON {
      passkey.user = options.user.id;
      const key = new Map<number, number | Uint8Array<ArrayBuffer>>([
        ...([
          [1, 2],
          [3, -7],
          [-1, 1],
        ] as const),
        [-2, new Uint8Array(Buffer.from(x, 'base64url'))],
        [-3, new Uint8Array(Buffer.from(y, 'base64url'))],
      ]);
      const length = Buffer.from([0, id.length]);
      const authData = new Uint8Array(
        Buffer.concat([
          authenticatorData(FLAGS | HAS_CREDENTIAL),
          ...[Buffer.alloc(16), length, id, isoCBOR.encode(key)],
        ]),
      );
      const attestation = new Map<string, string | Uint8Array<ArrayBuffer> | Map<string, string>>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]);
      const response = {
        clientDataJSON: text(clientData('webauthn.create', options.challenge)),
        attestationObject: text(isoCBOR.encode(attestation)),
        transports: ['internal' as const],
      };
      return { ...credential(), response };
    },
    /** Answers navigator.credentials.get(). */
    get({ challenge }: { challenge: string }): AuthenticationResponseJSON {
      const client = clientData('webauthn.get', challenge);
      const data = authenticatorData(FLAGS);
      const signature = sign('sha256', Buffer.concat([data, sha256(client)]), privateKey);
      const response = {
        clientDataJSON: text(client),
        authenticatorData: text(data),
        signature: text(signature),
        userHandle: passkey.user,
      };
      return { ...credential(), response };
    },
  });
}
