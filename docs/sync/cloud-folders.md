# Cloud folders

Open **Settings → Sync**, select a cloud folder option for the workspace, enter the existing remote folder and your OAuth app’s client ID, then sign in. Neuron stores OAuth tokens with the operating system’s credential store. The provider and people with access to the remote folder can read its filenames and contents. The connector starts when the workspace is open.

| Provider | Folder | OAuth registration |
| --- | --- | --- |
| Dropbox | A mounted folder path such as `Shared/Project` | A scoped Full Dropbox app with `files.content.read`, `files.content.write`, and `files.metadata.read`. Register `http://127.0.0.1:43839/callback` exactly and enter the app key in Neuron. |
| OneDrive | An existing folder such as `Projects/Notebook`, or a shared folder added as a shortcut in My files | A public desktop client that supports your Microsoft account type, with delegated `Files.ReadWrite.All` and `offline_access`. Add `http://127.0.0.1:43840/callback` as a native redirect URI in the application manifest. Neuron tests conditional writes with a disposable file before connecting. |
| Google Drive | A folder link or folder ID | Enable the Google Drive API and create a Desktop app client with the `https://www.googleapis.com/auth/drive.readonly` scope. Enter the app's client secret if Google requires it. Add your account as a test user while the OAuth app is in testing. |

Google Drive imports regular files from the selected folder. Drive can store several items with the same name, and Neuron requires verified conditional writes before enabling uploads. Existing connections also import read-only. Reconnect to replace a previously granted full-access sign-in with read-only access. Google Docs, Sheets and other Google-native files are skipped.

If an older connection left duplicates, choose one file to keep at the original path in Drive, give any conflict copies distinct names, and move historical copies outside the selected folder. Sync pauses on duplicate names until they are resolved. Drive's own revision history stays attached to each file.

For incoming changes to an existing local file, Neuron keeps the live local file and saves the incoming content beside it as a conflict copy. Open both files to compare them.

Dropbox and compatible OneDrive folders mirror regular files at their original paths and keep simultaneous changes as conflict copies. Across these providers, deleting a file on one side can restore it from the other. `.neuron/sync-ignore` can exclude a path from the connector. Hidden files, temporary files and executable formats are skipped. Disconnecting keeps the files on both sides and removes the saved sign-in from Neuron.

Use the workspace menu’s **Share…** action for provider instructions. Set each person’s edit or view access in the provider.
