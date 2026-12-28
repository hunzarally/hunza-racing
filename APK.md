# Hunza Rally APK plan (WebView wrapper)

## Rule: APK loads the deployed HTTPS game, never a bundled copy
- `GAME_URL = https://<your-render-service>.onrender.com/` (fill after deploy;
  keep it one config constant / BuildConfig field so server change = rebuild).
- WebView `loadUrl(GAME_URL)` only. Do NOT bundle `index.html` in assets:
  bundled page has no server host, so online match/voice/leaderboard break
  (client derives `wss://` from `location.host`).
- `usesCleartextTraffic=false`; HTTPS only (voice getUserMedia needs secure
  context; Render gives HTTPS automatically).

## AndroidManifest permissions
```xml
<uses-permission android:name="android.permission.INTERNET"/>
<uses-permission android:name="android.permission.RECORD_AUDIO"/>
<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS"/>
```
Request RECORD_AUDIO at runtime only when user taps Join voice.

## WebView settings
- javaScriptEnabled, domStorageEnabled (account token in localStorage),
  mediaPlaybackRequiresUserGesture=false.
- WebChromeClient.onPermissionRequest: grant RESOURCE_AUDIO_CAPTURE only
  (after Android RECORD_AUDIO granted); deny video/other resources.
- Keep screen on during race, landscape, fullscreen immersive.
- Back button: leave race/menu handling, confirm exit from lobby.
- Offline/error page with Retry button (Render free tier cold start ~30-60s:
  show "Server jag raha hai..." loading screen, auto-retry).

## Test checklist (2 real phones)
1. Phone A Wi-Fi, Phone B mobile data: same room code, full 3-lap race.
2. FPS/buttons (gas/brake/steer/nitro), reconnect after data off/on 10s.
3. Voice both ways (mic permission prompt), leave/rejoin.
4. Coins/leaderboard survive server restart (Postgres check via /health
   `store:"postgres"`).
