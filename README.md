# WhatsApp Web: Gemini Transcribe

A Chrome extension that adds a one-click transcribe button to every voice note in WhatsApp Web, using Google's `gemini-transcribe-1` model. You only need a Gemini API key.

The extension uses Chrome's built-in i18n: English by default, with Spanish included and used automatically when Chrome is in Spanish. To add another language, see [Translations](#translations).

> Independent project. Not affiliated with, endorsed by, or sponsored by WhatsApp, Meta, or Google.

## How it works

```
Direct mode (default, no server)

  WhatsApp Web + extension ───────── audio ────────► Gemini API
                           ◄──────── text ──────────

Local server mode (optional)

  WhatsApp Web + extension ── audio ──► server.py ── audio ──► Gemini API
                           ◄── text ───  (:8775)  ◄── text ───
```

| | Direct mode | Local server mode |
|---|---|---|
| Requires | A Gemini API key | A Gemini API key and Python 3.10+ |
| API key stored in | The browser (`chrome.storage.local`) | `server/.env` |
| Converts rejected formats with `ffmpeg` | No | Yes, if `ffmpeg` is installed |

Direct mode is the right choice for most people.

## Install

1. Download or clone this repository.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the `extension/` folder.
4. Create an API key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey).
5. Click the extension's icon, paste the key, and click **Save**. **Test key** checks it without sending any audio.
6. Reload the WhatsApp Web tab.

A small button now appears under each voice note. Click it to transcribe.

Requires Chrome 111 or later.

## Settings

Click the extension's icon to change these:

| Setting | Default | Notes |
|---|---|---|
| Connection | Direct Gemini API | Or **Local Python server** |
| Gemini API key | *(required)* | Direct mode only |
| Transcription type | Verbatim | Or **Smart**. Direct mode only |
| Custom vocabulary | *(empty)* | Comma-separated names or terms, up to 1000. Direct mode only |
| Server URL | `http://127.0.0.1:8775` | Local mode only. Must be `127.0.0.1` or `localhost` |

## Local server (optional)

```bash
cd server
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env    # then add your key to .env
python server.py
```

Then choose **Local Python server** in the extension's popup and click **Test**. You can also check the server with `curl http://127.0.0.1:8775/health`. After the first setup, `./run.sh` starts it.

The server listens only on `127.0.0.1` and rejects requests from web pages.

Settings in `server/.env`:

| Variable | Default | Notes |
|---|---|---|
| `GEMINI_API_KEY` | *(required)* | Your Gemini API key |
| `WA_PORT` | `8775` | If you change it, update the URL in the popup, click **Test** and allow access. If Chrome closes the popup to ask, the URL is still saved |
| `WA_GEMINI_MODEL` | `gemini-transcribe-1` | Transcription model |
| `WA_GEMINI_MODE` | `verbatim` | `verbatim` or `smart` |
| `WA_CUSTOM_VOCAB` | *(empty)* | Comma-separated names or terms, up to 1000 |

## Upgrading from 0.2.x

Earlier versions always used the local server. Version 0.3.0 defaults to direct mode, so to keep using your server, open the popup once and choose **Local Python server**. Until you do that or save an API key, transcribing shows a "missing API key" message and no audio is sent.

## Privacy

- Audio is sent only when you click the transcribe button. In direct mode it goes straight from your browser to Google's Gemini API. In local mode it goes through your own machine first.
- Google may keep what you send. The Interactions API stores requests and responses by default, for a period that depends on your plan. See [Google's documentation](https://ai.google.dev/gemini-api/docs/interactions) and the [Gemini API terms](https://ai.google.dev/gemini-api/terms).
- The API key is stored unencrypted in this browser profile and is sent only to `generativelanguage.googleapis.com`. Anyone with access to the profile could read it.
- Recordings over 12 MB are uploaded through Google's Files API and deleted after transcription. If that deletion fails, Google removes them after 48 hours.
- The extension does not log audio, transcripts, or keys, and has no analytics. The local server logs only the size and latency of each request, plus errors.
- Voice notes contain other people's voices. Make sure you are allowed to process them.

## Limitations

- WhatsApp Web changes often, and an update can break button detection or audio capture.
- Chrome caps extension messages at 64 MB, so recordings over roughly 45 MB fail in both modes.
- Each transcription has a two-minute limit, including upload time.

## Contributing

Issues and pull requests are welcome. The extension is plain JavaScript with no build step or dependencies.

```
extension/
  inject.js       captures voice note audio inside the page
  content.js      adds the button and the transcript card
  background.js   routes audio to the selected backend
  gemini.js       direct Gemini API client
  settings.js     shared settings
  i18n.js         looks up localized strings
  _locales/       interface text, one folder per language
  popup.*         settings popup
server/           optional local server
tests/            checks for the extension and the repository
```

Run the tests with Node 20 or later and Python 3.10 or later. They need no API key or extra packages:

```bash
node --test tests/*.test.js
python3 tests/test_server.py
```

### Translations

Copy `extension/_locales/en/messages.json` to a new folder named after the [Chrome locale code](https://developer.chrome.com/docs/extensions/reference/api/i18n#locales), such as `extension/_locales/fr/`, and translate each `message`. Keep the keys and the `$1`, `$2` placeholders unchanged. Chrome picks the language on its own.

### Keep in mind

`gemini.js` and `server.py` implement the same API call, so change them together. Never commit API keys, audio, or transcripts.

## License

[MIT](LICENSE)
