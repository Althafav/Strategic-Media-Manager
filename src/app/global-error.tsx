"use client";

export default function GlobalError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <html lang="en">
      <body>
        <main>
          <h1>Couldn’t load the media library</h1>
          <p>Try loading the page again.</p>
          <button type="button" onClick={retry}>Try again</button>
        </main>
      </body>
    </html>
  );
}
