# Security

Please report vulnerabilities privately with **Security > Report a vulnerability** on GitHub, not in a public issue.
Leave real phone numbers, message texts, SIP accounts, setup codes and pairing links out of any report.

## What protects what

- **Texts, call history and contacts** are encrypted with AES-256-GCM on one phone and decrypted on the other. The key travels
  only in the pairing link. The relay stores ciphertext and never has the key.
- **The relay** accepts new pairings only with its setup code. If no code is set, it accepts none.
- **Calls** use TLS and SRTP, but the SIP server takes part in setting up that encryption, so its operator could
  in principle listen in.
- **Outgoing calls** are placed only for callers on the Android app's allowed list. This trusts the caller address
  the SIP server reports, so use a hard-to-guess SIP username for the Android and restrict the dial-out prefixes.

## If something leaks

- Pairing link: pair again on the Android, which replaces the old pairing.
- Setup code: replace it with `npx wrangler secret put SETUP_CODE -c relay/wrangler.jsonc`.
- SIP password: change it with your SIP provider, then in the Android app.
