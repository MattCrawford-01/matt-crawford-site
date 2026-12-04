import { sql } from '@vercel/postgres';
import archiver from 'archiver';
import { Readable } from 'stream';

// This is the single link clients get in their order-confirmation email. It looks up
// everything digital they purchased, fetches each file server-side (with the storage
// token, since files are private), and streams it all back as one .zip — so clicking
// the link starts a real download instead of previewing files one at a time.
export default async function handler(req, res) {
  const { orderId } = req.query;
  if (!orderId) {
    return res.status(400).send('Missing order');
  }

  const orderResult = await sql`SELECT * FROM orders WHERE id = ${orderId};`;
  if (orderResult.rows.length === 0) {
    return res.status(404).send('Order not found');
  }
  const order = orderResult.rows[0];

  if (order.status !== 'paid') {
    return res.status(403).send('This order has not been paid yet.');
  }

  const cart = order.product_details.cart || [];
  const digitalItems = cart.filter(item => !item.key.startsWith('print_'));
  const mediaIds = [...new Set(digitalItems.flatMap(item => item.mediaIds))];

  if (mediaIds.length === 0) {
    return res.status(404).send('No digital files in this order.');
  }

  const mediaResult = await sql.query(
    `SELECT blob_url, filename, type, folder FROM media WHERE id = ANY($1::uuid[]) ORDER BY folder NULLS LAST, type, sort_order`,
    [mediaIds]
  );

  // Photos and videos are already compressed, so "store" (no extra compression) is much
  // faster and uses far less CPU than deflating them again for no size benefit.
  const archive = archiver('zip', { store: true });
  archive.on('error', (err) => {
    // Headers are likely already sent by this point since we're streaming —
    // just end the response, there's no clean way to report an error mid-stream.
    res.end();
  });

  // The response only starts once the first file has actually been fetched. If nothing can
  // be fetched, the client gets a clear error instead of an empty zip that Windows reports
  // as "the compressed folder is empty".
  let started = false;
  const startResponse = () => {
    if (started) return;
    started = true;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', 'attachment; filename="your-photos-and-videos.zip"');
    archive.pipe(res);
  };

  // Folder names come from the folders Matt uploaded (e.g. "Photos/Full Res"). Files uploaded
  // without a folder fall back to "Photos" or "Videos" by type. Names are cleaned so they
  // can't escape the zip or contain characters Windows/macOS reject.
  const cleanFolder = (f) => String(f || '')
    .split('/')
    .map(seg => seg.replace(/[\\:*?"<>|]/g, '_').trim())
    .filter(seg => seg && seg !== '.' && seg !== '..')
    .join('/');

  // Files are grouped into folders inside the zip. The guard below
  // stops two files sharing a name from silently overwriting each other within a folder.
  const usedNames = new Set();
  const uniqueName = (name) => {
    if (!usedNames.has(name)) { usedNames.add(name); return name; }
    const dot = name.lastIndexOf('.');
    const base = dot > -1 ? name.slice(0, dot) : name;
    const ext = dot > -1 ? name.slice(dot) : '';
    let i = 2;
    let candidate = `${base} (${i})${ext}`;
    while (usedNames.has(candidate)) { i++; candidate = `${base} (${i})${ext}`; }
    usedNames.add(candidate);
    return candidate;
  };

  const waitForEntry = () => new Promise((resolve) => {
    const done = () => { archive.off('entry', done); archive.off('error', done); resolve(); };
    archive.on('entry', done);
    archive.on('error', done);
  });

  for (const m of mediaResult.rows) {
    const fileRes = await fetch(m.blob_url, {
      headers: { Authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}` },
    });
    if (!fileRes.ok || !fileRes.body) {
      // Skip anything that failed to fetch rather than aborting the whole zip, but leave a
      // trace in the Vercel logs so a missing file can be tracked down.
      console.error(`download-order: could not fetch ${m.filename} (HTTP ${fileRes.status})`);
      continue;
    }
    startResponse();
    const folder = cleanFolder(m.folder) || (m.type === 'video' ? 'Videos' : 'Photos');
    // Stream each file straight into the zip instead of loading it fully into memory first.
    // Bytes start flowing to the client immediately, and big videos don't exhaust memory or
    // hit the function's time limit before anything has been sent.
    const entryDone = waitForEntry();
    archive.append(Readable.fromWeb(fileRes.body), { name: uniqueName(`${folder}/${m.filename}`) });
    await entryDone; // one file at a time keeps memory use flat
  }

  if (!started) {
    console.error(`download-order: no files could be fetched for order ${orderId}`);
    return res.status(502).send('Sorry, we could not retrieve your files right now. Please try again in a moment, or email contact@matt-crawford.com.');
  }

  await archive.finalize();
}
