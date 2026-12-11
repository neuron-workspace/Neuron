# WebDAV setup

With experimental sync enabled, open **Settings → Sync** and select **WebDAV** for your workspace. Enter the existing remote folder’s URL, your username, and an app password, then choose **Connect WebDAV**. Neuron tests the connection before syncing. Open the workspace to see sync status and any conflict copies.

WebDAV plain sync stores readable files and their real paths on the server. Choose a dedicated remote folder and protect access to it. Use HTTPS and a separate app password for each device. The server must honor conditional writes and provide strong ETags; a connection test will refuse an incompatible server.

For incoming changes to an existing local file, Neuron keeps the live local file and saves the incoming content beside it as a conflict copy. Mirror downloads require a filesystem that supports hard links for atomic file creation.

## Self-signed certificates (NAS, home servers)

A server with a publicly trusted certificate connects without extra steps. If the certificate is not publicly trusted (for example, a self-signed certificate on a Synology or QNAP NAS), Settings shows the server's key fingerprint (SPKI-SHA256, base64) before connecting. Compare it with the fingerprint from the server itself, then confirm. On the server, or any computer that reaches it directly, this prints the fingerprint:

```sh
openssl s_client -connect nas.example:443 </dev/null 2>/dev/null | openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl enc -base64
```

From then on Neuron trusts only that key for this server. If the key ever changes, sync stops with an explanation, and there is no option to ignore it. If you replaced the certificate yourself, turn off sync for the workspace and set up WebDAV again to confirm the new fingerprint. Plain `http` is allowed only to `127.0.0.1`.

## Nextcloud

1. In Nextcloud, open your personal settings, then **Security**. Create a device-specific app password and save it when shown.
2. Find your WebDAV URL in the Files settings. It normally has the form `https://cloud.example.com/remote.php/dav/files/USERNAME/`; include your installation's subdirectory if it has one. Use a dedicated folder beneath this URL for the workspace.
3. Use the Nextcloud username and the new app password. Revoke the device password in Nextcloud if the device is lost or no longer needs access.

See [Nextcloud's WebDAV guide](https://docs.nextcloud.com/server/stable/user_manual/en/files/access_webdav.html) and [device password guide](https://docs.nextcloud.com/server/stable/user_manual/en/session_management.html).

## Koofr

1. In the Koofr web app, open your profile menu, choose **Preferences**, then **Password**. Under **App passwords**, name and generate a new password.
2. Koofr's WebDAV address is `https://app.koofr.net/dav/Koofr/`. Choose a dedicated folder beneath it, and use your Koofr login email and the generated app password.
3. Revoke the app password in Koofr when it is no longer needed.

See [Koofr's app password instructions](https://koofr.eu/help/linking-koofr-with-desktops/how-to-generate-an-application-specific-password-in-koofr/) and [WebDAV connection details](https://koofr.eu/help/koofr_with_webdav/how-do-i-connect-a-service-to-koofr-through-webdav/). Server compatibility with Neuron's conditional-write requirements must be checked by the setup probe.
