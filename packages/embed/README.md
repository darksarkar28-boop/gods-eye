# Gods Eye Embed SDK

Add an interactive 3D globe to a website with a title, custom colors, and a
starting camera position. The globe runs on your Gods Eye host and retains its
map attribution.

## Configure the globe host

Register each site's public embed key and allowed origins in the host's
`.env`. Restart the server after changes.

```dotenv
GEV_EMBED_KEYS='{"atlas-example-key":["https://travel.example","http://localhost:5173"]}'
```

Use a different key for each site or customer. Each value is a list of exact
origins with their ports when applicable. Use HTTPS for deployed sites and
HTTP on `localhost` or `127.0.0.1` for local tests. Set `GEV_ALLOWED_HOSTS` for
the globe's own hostname if your deployment requires it.

The server returns the key's allowlist in the `Content-Security-Policy`
`frame-ancestors` response header. Each ancestor of a nested frame must be
allowed. Preserve the query and the response headers in your reverse proxy,
and let the keyed request reach Gods Eye's development or preview middleware.
Use an HTTPS reverse proxy for a remote deployment. A static upload of
`dist/` cannot read `GEV_EMBED_KEYS`. Leave `GEV_EMBED_FRAME_ANCESTORS` unset to
require a key for framing the app. [CSP framing directive](https://www.w3.org/TR/CSP3/#directive-frame-ancestors)

The embed key governs where a browser can display the frame. Treat it as
public. Configure provider access and private server credentials on the
globe host through the existing provider setup.

## Install from a checkout

Run `npm pack ./packages/embed` at the Gods Eye repository root, then run
`npm install /path/to/godseye-embed-0.1.0.tgz` in the website project.

## JavaScript

```html
<div id="globe"></div>
<script type="module">
  import { mountGlobe } from '@godseye/embed';
  mountGlobe('#globe', {
    url: 'https://globe.example', apiKey: 'atlas-example-key',
    title: 'Travel Atlas', theme: { accent: '#66bde2' },
    camera: { lat: 35.68, lon: 139.76, altitude_m: 500000 },
  });
</script>
```

Use an npm-aware bundler for this example. The returned instance exposes
`ready`, `setCamera(camera)`, and `destroy()`. Wait for `ready` when your page
needs to act after the starting view. The camera promise resolves when its
flight completes. Call `destroy()` when removing the widget. Camera values use
degrees and metres. Use `height` to set the widget height in CSS units.

## React

```jsx
import { Globe } from '@godseye/embed/react';
const options = {
  url: 'https://globe.example', apiKey: 'atlas-example-key', title: 'Travel Atlas',
};
export default function Page() {
  return <Globe options={options} />;
}
```

## Vue

```vue
<script setup>
import { Globe } from '@godseye/embed/vue';
const options = {
  url: 'https://globe.example', apiKey: 'atlas-example-key', title: 'Travel Atlas',
};
</script>
<template><Globe :options="options" /></template>
```

Both wrappers remove the iframe on unmount and start a new embed when the
`options` object is replaced. Keep the same object while its configuration is
unchanged.
