# S3-compatible sync setup

Use a private bucket dedicated to Neuron. Enter access keys only in Neuron's **Settings → Sync**; never put them in chat or files. Neuron stores the saved key using this computer's keychain.

## AWS S3

1. Create one private bucket in your chosen AWS region. Block all public access and turn on versioning.
2. Create an IAM user and an access key for Neuron. Attach a policy scoped to that bucket: `s3:ListBucket` on `arn:aws:s3:::BUCKET`, and `s3:GetObject` and `s3:PutObject` on `arn:aws:s3:::BUCKET/*`. Replace `BUCKET` with your bucket name. Do not grant access to other buckets.
3. This policy is append-only: without `s3:DeleteObject`, mailbox messages and `neuron-probe-*` setup objects stay behind. To allow Neuron to clean those up, optionally grant `s3:DeleteObject` on `arn:aws:s3:::BUCKET/*` in a separate policy. Check the provider docs for policy creation and any additional restrictions on your account.
4. In Neuron, leave **Endpoint** blank and enter the bucket's **Region** and **Bucket**.

## Cloudflare R2

1. Create a private R2 bucket and a bucket-scoped API token with **Object Read & Write** permission. Check the provider docs for current token and bucket settings.
2. In Neuron, enter `https://<account-id>.r2.cloudflarestorage.com` as **Endpoint**, `auto` as **Region**, and the bucket name as **Bucket**. Use the token's access key ID and secret access key in the fields below.

## Self-hosted S3

Create a private bucket and a credential limited to listing the bucket and reading and writing its objects. Grant deletion only if cleanup is wanted; check the provider docs for the equivalent permissions. Enter the server's HTTPS origin as **Endpoint**, its signing region as **Region**, and its bucket name as **Bucket**. Neuron uses path-style addressing. For a certificate pin, enter the base64 SHA-256 hash of the server's public key (SPKI) in **Certificate pin (optional)**; check the provider docs for how to obtain and rotate it.

## Finish in Neuron

1. Optionally enter **Key prefix (optional)** to place sync objects under a folder-like prefix.
2. Enter **Access key ID** and **Secret access key**, then select **Save key** and **Test connection**. The setup check refuses stores that ignore `If-None-Match`, because sync requires write-once objects.
3. Complete setup or joining in Settings. Keep your recovery key safe separately from the bucket credentials.

Neuron polls in short bursts after focus or an edit, and every five minutes when idle. Provider request and storage charges can therefore apply; check the provider docs for pricing.

A stolen bucket key gives access to encrypted sync data (ciphertext), not the workspace decryption keys. A key with delete permission can delete the remote copy; local copies survive. An append-only key cannot delete objects, but can still read ciphertext and write objects.
