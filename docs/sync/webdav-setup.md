# WebDAV setup

WebDAV setup in Neuron is still under development. The information below helps you prepare a server; the Settings connection flow is not available yet.

WebDAV plain sync stores readable files and their real paths on the server. Choose a dedicated remote folder and protect access to it. Use HTTPS and a separate app password for each device. The server must honor conditional writes and provide strong ETags; a connection test will refuse an incompatible server.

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
