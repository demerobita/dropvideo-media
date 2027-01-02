# YouTube download setup and verification

This service uses `yt-dlp` to inspect and fetch YouTube media, bgutil's long-running local HTTP PO Token provider for the configured YouTube clients, and FFmpeg to prepare the output file. The image pins yt-dlp to `2026.12.12` and bgutil to `2.0.2` so a deploy is repeatable. The image removes bgutil's one-shot script plugin because its startup check can hit a 15-second Node subprocess timeout before the HTTP provider is tried. A pin makes deployments reproducible; it cannot guarantee that YouTube will accept a request from a particular host or account.

Only download videos you own or have permission to download, and comply with the source site's terms.

## Render environment

The code defaults are:

| Variable | Default | Purpose |
| --- | --- | --- |
| `YTDLP_YOUTUBE_CLIENTS` | `mweb,tv,web_safari` | YouTube player clients tried by yt-dlp. Use a comma separated list of supported client names. |
| `YTDLP_VERBOSE` | `0` | Set to `1` briefly to enable filtered extractor diagnostics in Render logs. |
| `YTDLP_COOKIES` | unset | Optional Netscape-format cookie file contents. Treat this as a password. |
| `YTDLP_COOKIES_B64` | unset | Optional base64 encoding of that same Netscape-format file. |

The service starts the bgutil HTTP provider in the same Render container and checks its local `/ping` endpoint before it listens. `/v1/health` reports this as `poTokenProvider.ready`. YouTube extraction uses `youtubepot-bgutilhttp` at `127.0.0.1:4416`; the script provider is removed from the image so yt-dlp cannot block while checking the script's `--version`.

For cookies, prefer a Render secret file mounted at `/etc/secrets/cookies.txt`. Export cookies for an account you control, in Netscape format, and add the file as a Render secret file. Never commit cookies to Git, put them in a public issue, or paste them into chat. A loaded-cookie health flag means only that the file was accepted locally; it does not prove that cookies are valid or that they grant access to a video. Cookies also cannot guarantee a particular format is available.

Keep the current client default initially. If the diagnostics show the PO Token provider is not loaded, fix the image/build first. If the provider is loaded but YouTube rejects requests, try a different client list as a Render environment variable and redeploy. Client availability changes over time; do not treat a particular list as permanent. Avoid account cookies unless they are actually needed for content you are authorized to access.

## Check a deployment

1. After Render reports the new deployment as live, open `https://dropvideo-media.onrender.com/v1/health`. Confirm `ok` is true, `version` is `1.1.5`, `ytDlpVersion` is `2026.12.12`, and `youtubeClients` matches the intended configuration. The health route does not expose cookie contents.
2. Temporarily set `YTDLP_VERBOSE=1` in Render, redeploy, and submit a video you own or have permission to download. Read the Render logs for the filtered `PO Token Providers` and token-generation messages. These lines do not print cookies, token values, or source URLs. Set the variable back to `0` after diagnosis.
3. In the site, analyze the video and select a resolution that the source reports. Complete the download. A resolution is available only if YouTube actually exposes a matching stream; the service's exact selectors must fail rather than silently label a lower resolution as 1080p or 1440p.
4. Verify the saved file with `ffprobe` (or MediaInfo):

   ```sh
   ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=s=x:p=0 downloaded.mp4
   ```

   A 1080p result should report a height of `1080`; 2K/QHD should report `1440`. If the source does not provide that stream to the service, selecting it must not be presented as a successful download.

## If the download still fails

- `Requested format is not available`: check the video's formats as seen by the deployed service and whether it offers the selected height and MP4-compatible streams. This message alone does not identify whether the cause is client selection, a PO Token, account gating, or source availability.
- No provider/token-generation lines: check that health reports `poTokenProvider.ready: true`, that the Docker build installed the pinned bgutil package and compiled its server, and that the runtime service can reach the provider. Render Free does not provide an interactive shell, so use build and runtime logs.
- `Sign in to confirm`, HTTP 403, or HTTP 429: the source is rejecting or throttling the service. Cookies or changing clients may help in some cases but are not a guaranteed or durable fix.
- A successful analysis followed by failed download: compare the analysis and job error lines. They both use the same yt-dlp client and provider configuration; the selected stream can still fail when fetched.

The free Render plan has limited compute and no interactive shell. Large high-resolution videos can exceed its available time or memory even when the stream is available. If YouTube changes its extraction behavior, update yt-dlp/provider versions and redeploy; retest with an authorized sample before claiming the fix works.
