# Cloud folders

Open **Settings → Sync**, select a cloud folder option for the workspace, enter the existing remote folder and your OAuth app’s client ID, then sign in. Neuron stores OAuth tokens with the operating system’s credential store. The provider and people with access to the remote folder can read its filenames and contents. The connector starts when the workspace is open.

| Provider | Folder | OAuth registration |
| --- | --- | --- |
| Dropbox | A mounted folder path such as `Shared/Project` | A scoped Full Dropbox app with `files.content.read`, `files.content.write`, and `files.metadata.read`. Register `http://127.0.0.1:43839/callback` exactly and enter the app key in Neuron. |
| OneDrive | An existing folder such as `Projects/Notebook`, or a shared folder added as a shortcut in My files | A public desktop client that supports your Microsoft account type, with delegated `Files.ReadWrite.All` and `offline_access`. Add `http://127.0.0.1:43840/callback` as a native redirect URI in the application manifest. Neuron tests conditional writes with a disposable file before connecting. |
| Google Drive | A folder link or folder ID | Enable the Google Drive API and create a Desktop app client with the `drive.readonly` scope. Add your account as a test user while the OAuth app is in testing. |

Google Drive imports regular files. Give the account you use to sign in direct access to the Drive folder before connecting it. Some link-only shares require a separate resource key. Local changes stay on this computer. Downloads preserve both versions when an edited file also changes on Drive. Google Drive permits multiple entries with the same name, so the connector pauses on duplicate names. To edit a shared Google Drive folder from multiple computers, open a folder synced by the Google Drive desktop app on each computer.

Dropbox and compatible OneDrive folders mirror regular files in both directions. Files remain at their original paths. Simultaneous changes make a conflict copy, and deleting a file on one side can restore it from the other. `.neuron/sync-ignore` can exclude a path from the connector. Hidden files, temporary files and executable formats are skipped. Disconnecting keeps the files on both sides and removes the saved sign-in from Neuron.

Use the workspace menu’s **Share…** action for provider instructions. Set each person’s edit or view access in the provider.
