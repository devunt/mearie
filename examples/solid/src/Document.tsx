import { HydrationScript, type JSX } from '@solidjs/web';

const Document = (props: { children?: JSX.Element }) => (
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <link rel="icon" href="/favicon.ico" />
      <HydrationScript />
    </head>
    <body>{props.children}</body>
  </html>
);

export default Document;
