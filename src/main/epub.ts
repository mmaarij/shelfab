import fs from 'fs';
import path from 'path';
import JSZip from 'jszip';
import type { BookMetadata } from '../shared/types';
import { getSetting, linkEpub as dbLinkEpub, updateCoverPath, getAllBooks, getBook } from './database';

/**
 * Extract the cover image from an EPUB and save it to a temp location.
 * Returns the path to the extracted cover image, or null if none found.
 */
export async function extractCoverFromEpub(epubPath: string): Promise<string | null> {
  try {
    const data = await fs.promises.readFile(epubPath);
    const zip = await JSZip.loadAsync(data);

    const { opfPath, opfContent } = await findOpf(zip);
    if (!opfContent) return null;

    // Strategy 1: Look for cover-image property (EPUB3)
    let coverHref = findCoverHrefFromProperties(opfContent);

    // Strategy 2: Look for meta name="cover" (EPUB2)
    if (!coverHref) {
      coverHref = findCoverHrefFromMeta(opfContent);
    }

    if (!coverHref) {
      const match = opfContent.match(/<item[^>]*id="[^"]*cover[^"]*"[^>]*href="([^"]+)"[^>]*\/>/i);
      if (match) coverHref = match[1];
    }

    if (!coverHref) return null;

    // Resolve relative to OPF location
    const opfDir = opfPath ? path.dirname(opfPath).replace(/\\/g, '/') : '';
    const fullCoverPath = opfDir && opfDir !== '.' ? `${opfDir}/${coverHref}` : coverHref;

    const coverFile = zip.file(fullCoverPath);
    if (!coverFile) return null;

    const coverData = await coverFile.async('nodebuffer');
    const ext = path.extname(coverHref).toLowerCase() || '.jpg';

    // Save to temp
    const tmpDir = path.join(require('os').tmpdir(), 'shelfab-covers');
    await fs.promises.mkdir(tmpDir, { recursive: true });
    const tmpPath = path.join(tmpDir, `cover_${Date.now()}${ext}`);
    await fs.promises.writeFile(tmpPath, coverData);

    return tmpPath;
  } catch (err) {
    console.error('Failed to extract cover from EPUB:', err);
    return null;
  }
}

/**
 * Extract ISBN from an EPUB's metadata.
 */
export async function extractIsbnFromEpub(epubPath: string): Promise<string | null> {
  try {
    const data = await fs.promises.readFile(epubPath);
    const zip = await JSZip.loadAsync(data);
    const { opfContent } = await findOpf(zip);
    
    if (!opfContent) return null;
    
    const isbnMatch = opfContent.match(/<dc:identifier[^>]*opf:scheme="ISBN"[^>]*>(.*?)<\/dc:identifier>/is);
    if (isbnMatch && isbnMatch[1]) {
      return isbnMatch[1].trim();
    }
    
    return null;
  } catch (err) {
    console.error('Failed to extract ISBN from EPUB:', err);
    return null;
  }
}

/**
 * Extract Title and Author from an EPUB's metadata.
 */
export async function extractEpubMetadata(epubPath: string): Promise<{ title?: string; author?: string } | null> {
  try {
    const data = await fs.promises.readFile(epubPath);
    const zip = await JSZip.loadAsync(data);
    const { opfContent } = await findOpf(zip);
    
    if (!opfContent) return null;
    
    const titleMatch = opfContent.match(/<dc:title[^>]*>(.*?)<\/dc:title>/is);
    const authorMatch = opfContent.match(/<dc:creator[^>]*>(.*?)<\/dc:creator>/is);
    
    return {
      title: titleMatch ? titleMatch[1].trim() : undefined,
      author: authorMatch ? authorMatch[1].trim() : undefined,
    };
  } catch (err) {
    console.error('Failed to extract metadata from EPUB:', err);
    return null;
  }
}

function findCoverHrefFromProperties(opfContent: string): string | null {
  const match = opfContent.match(/<item[^>]*properties="[^"]*cover-image[^"]*"[^>]*href="([^"]+)"[^>]*\/?>/i);
  if (match) return match[1];
  const match2 = opfContent.match(/<item[^>]*href="([^"]+)"[^>]*properties="[^"]*cover-image[^"]*"[^>]*\/?>/i);
  return match2?.[1] || null;
}

function findCoverHrefFromMeta(opfContent: string): string | null {
  const metaMatch = opfContent.match(/<meta[^>]*name="cover"[^>]*content="([^"]+)"[^>]*\/?>/i);
  if (!metaMatch) return null;
  const coverId = metaMatch[1];
  const itemMatch = opfContent.match(new RegExp(`<item[^>]*id="${coverId}"[^>]*href="([^"]+)"[^>]*\\/?>`, 'i'));
  return itemMatch?.[1] || null;
}

/**
 * Compare two filesystem paths, accounting for case-insensitivity on Windows.
 */
function pathsEqual(a: string, b: string): boolean {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  if (process.platform === 'win32') {
    return resolvedA.toLowerCase() === resolvedB.toLowerCase();
  }
  return resolvedA === resolvedB;
}

/**
 * Check whether filePath is strictly inside dirPath (case-insensitive on Windows).
 */
function isPathInsideDir(filePath: string, dirPath: string): boolean {
  const resolvedFile = path.resolve(filePath);
  const resolvedDir = path.resolve(dirPath);
  const normFile = process.platform === 'win32' ? resolvedFile.toLowerCase() : resolvedFile;
  const normDir = process.platform === 'win32' ? resolvedDir.toLowerCase() : resolvedDir;
  const dirWithSep = normDir.endsWith(path.sep) ? normDir : normDir + path.sep;
  return normFile.startsWith(dirWithSep);
}

/**
 * Retry transient Windows file-lock errors (EBUSY / EPERM / EACCES).
 */
async function retryFsOp<T>(fn: () => Promise<T>, retries = 4, delayMs = 150): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (err: any) {
      lastErr = err;
      if (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES') {
        await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/**
 * Generates a safe filename for a book.
 */
function generateSafeFilename(title: string, author?: string | null, fallbackId?: string): string {
  let name = title;
  if (author && author.trim()) {
    name = `${title} (${author.trim()})`;
  }
  return name.replace(/[<>:"/\\|?*]/g, '_').trim() || fallbackId || 'book';
}

/**
 * Copy an EPUB to the managed library folder and update the DB.
 * If this book already had a differently-named file inside the library folder, removes the old copy.
 */
export async function copyEpubToLibrary(
  tsgId: string,
  sourcePath: string,
  title: string,
  author?: string | null
): Promise<string> {
  const libraryFolder = getSetting('libraryFolder');
  if (!libraryFolder) {
    throw new Error('No managed library folder set. Please set one in Settings.');
  }

  await fs.promises.mkdir(libraryFolder, { recursive: true });

  const existingBook = getBook(tsgId);
  const previousPath = existingBook?.epub_path || null;

  const safeName = generateSafeFilename(title, author, tsgId);
  const destPath = path.join(libraryFolder, `${safeName}.epub`);

  if (pathsEqual(sourcePath, destPath)) {
    // Handle case-only rename on Windows if sourcePath is already the target file
    if (path.resolve(sourcePath) !== path.resolve(destPath)) {
      await retryFsOp(() => fs.promises.rename(sourcePath, destPath));
    }
  } else {
    await retryFsOp(() => fs.promises.copyFile(sourcePath, destPath));
  }

  // If re-linking and the book previously had a different file in the library folder, remove the stale copy
  if (
    previousPath &&
    isPathInsideDir(previousPath, libraryFolder) &&
    !pathsEqual(previousPath, destPath) &&
    !pathsEqual(previousPath, sourcePath)
  ) {
    await retryFsOp(() => fs.promises.unlink(previousPath)).catch((err: any) => {
      if (err?.code !== 'ENOENT') {
        console.error(`Failed to remove previous EPUB ${previousPath}:`, err);
      }
    });
  }

  dbLinkEpub(tsgId, destPath);

  return destPath;
}

/**
 * Re-export all books that have EPUBs to the managed library folder.
 */
export async function reExportAllBooks(
  progressCallback?: (current: number, total: number, title: string) => void
): Promise<void> {
  const libraryFolder = getSetting('libraryFolder');
  if (!libraryFolder) {
    throw new Error('No managed library folder set.');
  }

  await fs.promises.mkdir(libraryFolder, { recursive: true });

  const books = getAllBooks().filter(b => b.epub_path);
  const total = books.length;

  for (let i = 0; i < books.length; i++) {
    const book = books[i];
    if (!book.epub_path) continue;

    progressCallback?.(i + 1, total, book.title);

    try {
      // Check if source file exists
      await fs.promises.access(book.epub_path);
      
      const safeName = generateSafeFilename(book.title, book.author, book.tsg_id);
      const destPath = path.join(libraryFolder, `${safeName}.epub`);

      // Only move/copy if the epub_path is different from destPath
      if (path.resolve(book.epub_path) !== path.resolve(destPath)) {
        if (isPathInsideDir(book.epub_path, libraryFolder)) {
          // Rename in-place inside the canonical library folder so we never leave a 2nd copy
          await retryFsOp(() => fs.promises.rename(book.epub_path!, destPath));
        } else {
          await retryFsOp(() => fs.promises.copyFile(book.epub_path!, destPath));
        }
        
        dbLinkEpub(book.tsg_id, destPath);
      }
    } catch (err) {
      console.error(`Failed to re-export ${book.title}:`, err);
    }
  }
}

async function findOpf(zip: JSZip): Promise<{ opfPath: string | null; opfContent: string | null }> {
  let opfPath: string | null = null;

  const containerXml = zip.file('META-INF/container.xml');
  if (containerXml) {
    const containerContent = await containerXml.async('text');
    const rootfileMatch = containerContent.match(/full-path="([^"]+\.opf)"/);
    if (rootfileMatch) opfPath = rootfileMatch[1];
  }

  if (!opfPath) {
    zip.forEach((relativePath) => {
      if (relativePath.endsWith('.opf') && !opfPath) opfPath = relativePath;
    });
  }

  if (!opfPath) return { opfPath: null, opfContent: null };

  const opfFile = zip.file(opfPath);
  if (!opfFile) return { opfPath: null, opfContent: null };

  const opfContent = await opfFile.async('text');
  return { opfPath, opfContent };
}

/**
 * Edit EPUB metadata by extracting the zip, modifying content.opf, and repackaging.
 */
export async function editEpubMetadata(
  epubPath: string,
  metadata: BookMetadata,
  tsgId: string
): Promise<void> {
  const data = await fs.promises.readFile(epubPath);
  const zip = await JSZip.loadAsync(data);

  const { opfPath, opfContent: rawOpf } = await findOpf(zip);
  if (!opfPath || !rawOpf) {
    throw new Error('Could not find content.opf in EPUB');
  }

  let opfContent = rawOpf;
  opfContent = updateOpfMetadata(opfContent, metadata);

  // Handle cover image replacement
  if (metadata.coverImagePath) {
    const coverData = await fs.promises.readFile(metadata.coverImagePath);
    const ext = path.extname(metadata.coverImagePath).toLowerCase();
    const mimeType = ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif' : 'image/jpeg';

    let coverHref = findCoverHrefFromProperties(opfContent)
      || findCoverHrefFromMeta(opfContent);

    if (!coverHref) {
      coverHref = `images/cover${ext}`;
    }

    const opfDir = path.dirname(opfPath).replace(/\\/g, '/');
    const coverFullPath = opfDir && opfDir !== '.' ? `${opfDir}/${coverHref}` : coverHref;

    zip.file(coverFullPath, coverData);

    if (!opfContent.includes('id="cover-image"')) {
      const manifestEnd = opfContent.indexOf('</manifest>');
      if (manifestEnd > -1) {
        const coverItem = `  <item id="cover-image" href="${coverHref}" media-type="${mimeType}" properties="cover-image"/>\n  `;
        opfContent = opfContent.slice(0, manifestEnd) + coverItem + opfContent.slice(manifestEnd);
      }
    }
  }

  zip.file(opfPath, opfContent);

  const updatedData = await zip.generateAsync({
    type: 'nodebuffer',
    mimeType: 'application/epub+zip',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  });

  // Determine canonical target path and maintain a single canonical file (never create a 2nd copy)
  const libraryFolder = getSetting('libraryFolder');
  const book = getBook(tsgId);
  let targetPath = epubPath;

  if (libraryFolder && book) {
    await fs.promises.mkdir(libraryFolder, { recursive: true });
    const displayTitle = metadata.title?.trim() || book.title;
    const displayAuthor = metadata.author !== undefined ? metadata.author : book.author;
    const safeName = generateSafeFilename(displayTitle, displayAuthor, tsgId);
    const destPath = path.join(libraryFolder, `${safeName}.epub`);

    if (path.resolve(epubPath) !== path.resolve(destPath)) {
      if (isPathInsideDir(epubPath, libraryFolder)) {
        // Rename the existing canonical file in-place before writing updated contents
        await retryFsOp(() => fs.promises.rename(epubPath, destPath));
      }
      targetPath = destPath;
      dbLinkEpub(tsgId, destPath);
    }
  }

  await retryFsOp(() => fs.promises.writeFile(targetPath, updatedData));

  if (metadata.coverImagePath) {
    updateCoverPath(tsgId, metadata.coverImagePath);
  }
}

function updateOpfMetadata(opfContent: string, metadata: BookMetadata): string {
  opfContent = opfContent.replace(
    /<dc:title[^>]*>.*?<\/dc:title>/s,
    `<dc:title>${escapeXml(metadata.title)}</dc:title>`
  );

  opfContent = opfContent.replace(
    /<dc:creator[^>]*>.*?<\/dc:creator>/s,
    `<dc:creator>${escapeXml(metadata.author)}</dc:creator>`
  );

  if (opfContent.includes('<dc:description')) {
    opfContent = opfContent.replace(
      /<dc:description[^>]*>.*?<\/dc:description>/s,
      `<dc:description>${escapeXml(metadata.description)}</dc:description>`
    );
  } else {
    opfContent = opfContent.replace(
      /(<dc:title[^>]*>.*?<\/dc:title>)/s,
      `$1\n    <dc:description>${escapeXml(metadata.description)}</dc:description>`
    );
  }

  if (metadata.isbn) {
    if (opfContent.match(/<dc:identifier[^>]*opf:scheme="ISBN"[^>]*>/i)) {
      opfContent = opfContent.replace(
        /<dc:identifier[^>]*opf:scheme="ISBN"[^>]*>.*?<\/dc:identifier>/is,
        `<dc:identifier opf:scheme="ISBN">${escapeXml(metadata.isbn)}</dc:identifier>`
      );
    } else {
      opfContent = opfContent.replace(
        /(<dc:title[^>]*>.*?<\/dc:title>)/s,
        `$1\n    <dc:identifier id="isbn" opf:scheme="ISBN">${escapeXml(metadata.isbn)}</dc:identifier>`
      );
    }
  }

  return opfContent;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Search Open Library API by ISBN to get metadata.
 */
export async function searchIsbn(isbn: string): Promise<{
  title: string;
  author: string;
  description: string;
} | null> {
  try {
    const cleanIsbn = isbn.replace(/[-\s]/g, '');

    // Try the books API first
    const url = `https://openlibrary.org/api/books?bibkeys=ISBN:${cleanIsbn}&format=json&jscmd=data`;
    const resp = await fetch(url);
    const data = await resp.json() as Record<string, any>;

    const key = `ISBN:${cleanIsbn}`;
    if (!data[key]) {
      // Fallback: try the search API
      const searchUrl = `https://openlibrary.org/search.json?isbn=${cleanIsbn}&limit=1`;
      const searchResp = await fetch(searchUrl);
      const searchData = await searchResp.json() as any;
      
      if (searchData.docs?.length > 0) {
        const doc = searchData.docs[0];
        // Try to get description from the work
        let description = '';
        if (doc.key) {
          try {
            const workResp = await fetch(`https://openlibrary.org${doc.key}.json`);
            const workData = await workResp.json() as any;
            description = typeof workData.description === 'string' 
              ? workData.description 
              : workData.description?.value || '';
          } catch {}
        }
        return {
          title: doc.title || '',
          author: doc.author_name?.join(', ') || '',
          description,
        };
      }
      return null;
    }

    const book = data[key];

    // Get description - try multiple sources
    let description = '';
    if (book.notes) {
      description = typeof book.notes === 'string' ? book.notes : book.notes.value || '';
    } else if (book.excerpts?.[0]?.text) {
      description = book.excerpts[0].text;
    }

    // If no description from books API, try the works API
    if (!description && book.key) {
      try {
        const workResp = await fetch(`https://openlibrary.org${book.key}.json`);
        const workData = await workResp.json() as any;
        description = typeof workData.description === 'string'
          ? workData.description
          : workData.description?.value || '';
      } catch {}
    }

    return {
      title: book.title || '',
      author: book.authors?.map((a: any) => a.name).join(', ') || '',
      description,
    };
  } catch (err) {
    console.error('ISBN search error:', err);
    return null;
  }
}

/**
 * Delete all EPUB files in the managed library folder.
 */
export async function clearLibraryFolder(): Promise<void> {
  const libraryFolder = getSetting('libraryFolder');
  if (!libraryFolder) return;

  try {
    const files = await fs.promises.readdir(libraryFolder);
    for (const file of files) {
      if (file.toLowerCase().endsWith('.epub')) {
        await fs.promises.unlink(path.join(libraryFolder, file)).catch(() => {});
      }
    }
  } catch (err) {
    console.error('Failed to clear library folder:', err);
  }
}

/**
 * Delete the temporary cover image cache.
 */
export async function deleteLocalCovers(): Promise<void> {
  const tmpDir = path.join(require('os').tmpdir(), 'shelfab-covers');
  try {
    const files = await fs.promises.readdir(tmpDir).catch(() => [] as string[]);
    for (const file of files) {
      await fs.promises.unlink(path.join(tmpDir, file)).catch(() => {});
    }
  } catch (err) {
    console.error('Failed to delete local covers:', err);
  }
}
