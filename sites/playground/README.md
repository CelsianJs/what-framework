# What Playground

Code from a shared link opens in the editor. Choose **Run shared code** in the
preview after reviewing it. Editing or saving the shared code leaves it paused
until you choose that button.

The preview runs in an isolated frame. It cannot use the editor page's DOM or
origin storage, open pop-ups, or navigate the editor page. Form submit handlers
work in the preview. Call `event.preventDefault()` to handle submissions in
JavaScript. The preview document blocks native form requests, including requests
to this site. To exercise real form navigation or a server submission, run the
example as a standalone app.

## Local browser checks

Install dependencies at the repository root with `npm ci` and at
`sites/playground` with `npm install`. Install the Playwright browsers from the
root with `npx playwright install`. Build the site and vendor modules from the
root before running either browser mode:

```sh
npm --prefix sites/playground run build
for mode in dev preview; do
  for browser in chromium firefox webkit; do
    node sites/playground/scripts/test-preview.mjs "$mode" "$browser"
  done
done
```

The harness uses a loopback server and blocks external HTTP requests. It leaves
local blob modules available to the browser.
