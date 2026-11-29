// extractors.js — Module dédié à l'extraction et la structuration locale (0 token API)
(function (global) {
  'use strict';

  function preprocessCanvasForOCR(sourceCanvas) {
    const scale = sourceCanvas.width < 1200 ? 2 : 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(sourceCanvas.width * scale);
    canvas.height = Math.round(sourceCanvas.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(sourceCanvas, 0, 0, canvas.width, canvas.height);

    try {
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const d = imgData.data;
      for (let i = 0; i < d.length; i += 4) {
        const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        const boosted = lum < 145 ? Math.max(0, lum * 0.65) : Math.min(255, 165 + (lum - 145) * 0.85);
        d[i] = d[i + 1] = d[i + 2] = boosted;
      }
      ctx.putImageData(imgData, 0, 0);
    } catch (_) {}
    return canvas;
  }

  function canvasToCompressedBase64(sourceCanvas, maxWidth = 850, quality = 0.72) {
    const pCanvas = document.createElement('canvas');
    const ratio = Math.min(1, maxWidth / Math.max(1, sourceCanvas.width));
    pCanvas.width = Math.max(1, Math.round(sourceCanvas.width * ratio));
    pCanvas.height = Math.max(1, Math.round(sourceCanvas.height * ratio));
    const ctx = pCanvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, pCanvas.width, pCanvas.height);
    ctx.drawImage(sourceCanvas, 0, 0, pCanvas.width, pCanvas.height);
    const dataUrl = pCanvas.toDataURL('image/jpeg', quality);
    pCanvas.width = 0;
    pCanvas.height = 0;
    return dataUrl.split(',')[1] || '';
  }

  async function blobToCanvas(blob) {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = url;
      });
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || img.width || 800;
      canvas.height = img.naturalHeight || img.height || 600;
      canvas.getContext('2d').drawImage(img, 0, 0);
      return canvas;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function extractEmbeddedMediaFromZip(archive, mediaPrefix, allPreviews) {
    if (!archive || !archive.files) return '';
    const mediaPaths = Object.keys(archive.files)
      .filter(p => p.startsWith(mediaPrefix) && /\.(png|jpe?g|webp|bmp)$/i.test(p))
      .sort();
    if (!mediaPaths.length) return '';

    const mediaNotes = [];
    let processed = 0;
    for (const path of mediaPaths) {
      if (processed >= 6) break;
      const entry = archive.file(path);
      if (!entry) continue;
      const blob = await entry.async('blob');
      if (!blob || blob.size < 6000) continue;
      processed++;
      try {
        const rawCanvas = await blobToCanvas(blob);
        if (rawCanvas.width < 120 || rawCanvas.height < 90) {
          rawCanvas.width = 0;
          rawCanvas.height = 0;
          continue;
        }
        if (allPreviews.length < 3) {
          const b64 = canvasToCompressedBase64(rawCanvas, 850, 0.74);
          if (b64) allPreviews.push(b64);
        }
        if (global.Tesseract && typeof global.Tesseract.recognize === 'function') {
          const ocrCanvas = preprocessCanvasForOCR(rawCanvas);
          const ocrRes = await global.Tesseract.recognize(ocrCanvas, 'fra');
          const ocrText = (ocrRes && ocrRes.data && ocrRes.data.text ? ocrRes.data.text : '')
            .replace(/\s+/g, ' ')
            .trim();
          if (ocrText.length >= 12) {
            mediaNotes.push(`[Contenu extrait de l'image intégrée ${processed}] : ${ocrText}`);
          }
          ocrCanvas.width = 0;
          ocrCanvas.height = 0;
        }
        rawCanvas.width = 0;
        rawCanvas.height = 0;
      } catch (_) {}
    }
    return mediaNotes.join('\n');
  }

  function cleanExtractedDocumentText(rawText) {
    let text = String(rawText || '')
      .replace(/\\r\\n/g, '\n')
      .replace(/\\n/g, '\n')
      .replace(/\r\n?/g, '\n')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+/g, ' ');

    text = text
      .replace(/\b([LldDcCjJmMnNsStT])\s+([eéèêaàâiîoôuùûy])\b/g, '$1$2')
      .replace(/\b([pPgGfF])\s+(arc|estionnaire|ournir)\b/g, '$1$2')
      .replace(/\s+([,.;:!?])/g, '$1')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    return text;
  }

  async function extractPdfText(file, extractionMetadata = {}) {
    if (!global.pdfjsLib) throw new Error('PDF.js est indisponible.');
    const buffer = await file.arrayBuffer();
    const pdf = await global.pdfjsLib.getDocument({ data: buffer }).promise;
    const allPreviews = [];
    const pageTexts = [];

    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const textContent = await page.getTextContent();
      const items = (textContent.items || [])
        .filter(it => it && typeof it.str === 'string' && it.str.trim().length > 0)
        .sort((a, b) => {
          const dy = (b.transform ? b.transform[5] : 0) - (a.transform ? a.transform[5] : 0);
          if (Math.abs(dy) > 4.5) return dy;
          return (a.transform ? a.transform[4] : 0) - (b.transform ? b.transform[4] : 0);
        });

      let pageText = '';
      let lastY = null;
      for (const item of items) {
        const str = item.str.trim();
        const y = Array.isArray(item.transform) ? item.transform[5] : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 4.5) {
          pageText += '\n';
        } else if (pageText && !pageText.endsWith('\n') && !pageText.endsWith(' ')) {
          pageText += ' ';
        }
        pageText += str;
        if (y !== null) lastY = y;
      }

      const cleanedPage = cleanExtractedDocumentText(pageText);

      let hasEmbeddedImage = false;
      try {
        if (typeof page.getOperatorList === 'function' && global.pdfjsLib.OPS) {
          const ops = await page.getOperatorList();
          const imgOps = new Set([
            global.pdfjsLib.OPS.paintImageXObject,
            global.pdfjsLib.OPS.paintInlineImageXObject,
            global.pdfjsLib.OPS.paintImageMaskXObject
          ]);
          hasEmbeddedImage = Array.isArray(ops.fnArray) && ops.fnArray.some(fn => imgOps.has(fn));
        }
      } catch (_) {}

      const needsOcr = cleanedPage.length < 45 && global.Tesseract && typeof global.Tesseract.recognize === 'function';
      if (needsOcr || (hasEmbeddedImage && allPreviews.length < 3)) {
        const viewport = page.getViewport({ scale: 1.6 });
        const canvas = document.createElement('canvas');
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;

        if (allPreviews.length < 3 && (needsOcr || hasEmbeddedImage)) {
          const b64 = canvasToCompressedBase64(canvas, 850, 0.72);
          if (b64) allPreviews.push(b64);
        }

        if (needsOcr && i <= 15) {
          const ocrCanvas = preprocessCanvasForOCR(canvas);
          const res = await global.Tesseract.recognize(ocrCanvas, 'fra');
          const ocrText = cleanExtractedDocumentText(res && res.data ? res.data.text : '');
          pageTexts.push(`--- PAGE ${i} / ${pdf.numPages} ---\n${ocrText.length > cleanedPage.length ? ocrText : cleanedPage}`);
          ocrCanvas.width = 0;
          ocrCanvas.height = 0;
        } else {
          pageTexts.push(`--- PAGE ${i} / ${pdf.numPages} ---\n${cleanedPage}`);
        }
        canvas.width = 0;
        canvas.height = 0;
      } else {
        pageTexts.push(`--- PAGE ${i} / ${pdf.numPages} ---\n${cleanedPage}`);
      }
    }

    extractionMetadata.allPreviews = allPreviews;
    return pageTexts.join('\n\n').trim();
  }

  async function extractTextFromFile(file, extractionMetadata = {}) {
    const ext = String(file.name || '').split('.').pop().toLowerCase();
    const allPreviews = [];

    if ((file.type && file.type.startsWith('image/')) || ['jpg', 'jpeg', 'png', 'webp'].includes(ext)) {
      if (!global.Tesseract || typeof global.Tesseract.recognize !== 'function') {
        throw new Error('Le module OCR est indisponible pour lire cette image.');
      }
      const rawCanvas = await blobToCanvas(file);
      const b64 = canvasToCompressedBase64(rawCanvas, 900, 0.75);
      if (b64) allPreviews.push(b64);
      const ocrCanvas = preprocessCanvasForOCR(rawCanvas);
      const result = await global.Tesseract.recognize(ocrCanvas, 'fra');
      rawCanvas.width = 0; rawCanvas.height = 0;
      ocrCanvas.width = 0; ocrCanvas.height = 0;
      extractionMetadata.allPreviews = allPreviews;
      return cleanExtractedDocumentText(result && result.data ? result.data.text : '');
    }

    if (ext === 'pdf') return extractPdfText(file, extractionMetadata);
    if (ext === 'txt' || ext === 'md') return cleanExtractedDocumentText(await file.text());

    if (ext === 'docx') {
      if (!global.mammoth) throw new Error('Mammoth est indisponible pour lire le fichier Word.');
      const buf = await file.arrayBuffer();
      const rawRes = await global.mammoth.extractRawText({ arrayBuffer: buf.slice(0) });
      let htmlText = '';
      if (typeof global.mammoth.convertToHtml === 'function') {
        const htmlRes = await global.mammoth.convertToHtml({ arrayBuffer: buf.slice(0) });
        const docDom = new DOMParser().parseFromString(htmlRes.value || '', 'text/html');
        docDom.querySelectorAll('tr').forEach(tr => {
          const cells = Array.from(tr.querySelectorAll('th, td'))
            .map(c => c.textContent.replace(/\s+/g, ' ').trim())
            .filter(Boolean);
          if (cells.length) tr.replaceWith(docDom.createTextNode('\n[Tableau] ' + cells.join(' | ') + '\n'));
        });
        docDom.querySelectorAll('h1, h2, h3, h4, p, li').forEach(el => {
          if (el.parentNode) el.insertAdjacentText('afterend', '\n');
        });
        htmlText = (docDom.body && docDom.body.textContent ? docDom.body.textContent : '')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
      }
      let mediaText = '';
      if (global.JSZip) {
        const archive = await global.JSZip.loadAsync(buf.slice(0));
        mediaText = await extractEmbeddedMediaFromZip(archive, 'word/media/', allPreviews);
      }
      extractionMetadata.allPreviews = allPreviews;
      const baseText = cleanExtractedDocumentText(htmlText.length >= (rawRes.value || '').trim().length ? htmlText : rawRes.value);
      return mediaText ? `${baseText}\n\n${mediaText}`.trim() : baseText;
    }

    if (ext === 'pptx') {
      if (!global.JSZip) throw new Error('JSZip est indisponible pour lire le fichier PowerPoint.');
      const buf = await file.arrayBuffer();
      const archive = await global.JSZip.loadAsync(buf);
      const slidePaths = Object.keys(archive.files)
        .filter(path => /^ppt\/slides\/slide\d+\.xml$/i.test(path))
        .sort((a, b) => Number(a.match(/slide(\d+)/i)[1]) - Number(b.match(/slide(\d+)/i)[1]));
      const slideTexts = [];
      for (let idx = 0; idx < slidePaths.length; idx++) {
        const xml = new DOMParser().parseFromString(await archive.file(slidePaths[idx]).async('string'), 'application/xml');
        const parts = [];
        const tableNodes = new Set();
        for (const tr of Array.from(xml.getElementsByTagNameNS('*', 'tr'))) {
          const cells = Array.from(tr.getElementsByTagNameNS('*', 'tc')).map(tc => {
            const tNodes = Array.from(tc.getElementsByTagNameNS('*', 't'));
            tNodes.forEach(n => tableNodes.add(n));
            return tNodes.map(n => n.textContent.trim()).filter(Boolean).join(' ');
          }).filter(Boolean);
          if (cells.length) parts.push('[Tableau] ' + cells.join(' | '));
        }
        const paragraphs = Array.from(xml.getElementsByTagNameNS('*', 'p'))
          .map(p => Array.from(p.getElementsByTagNameNS('*', 't'))
            .filter(n => !tableNodes.has(n))
            .map(n => n.textContent.trim())
            .filter(Boolean)
            .join(' '))
          .filter(Boolean);
        const body = [...paragraphs, ...parts].join('\n').trim();
        if (body) slideTexts.push(`--- PAGE ${idx + 1} / ${slidePaths.length} ---\n${body}`);
      }
      const mediaText = await extractEmbeddedMediaFromZip(archive, 'ppt/media/', allPreviews);
      extractionMetadata.allPreviews = allPreviews;
      const baseText = cleanExtractedDocumentText(slideTexts.join('\n\n'));
      return mediaText ? `${baseText}\n\n${mediaText}`.trim() : baseText;
    }

    if (ext === 'doc' || ext === 'ppt') {
      throw new Error('Les anciens formats .doc et .ppt ne sont pas pris en charge. Enregistrez le fichier au format .docx ou .pptx.');
    }
    throw new Error('Format non pris en charge. Importez un PDF, Word .docx, PowerPoint .pptx, TXT ou Markdown.');
  }

  function getDocumentChapters(doc) {
    if (!doc) return [];
    const rawSource = cleanExtractedDocumentText(doc.fullText || doc.cleanedText || doc.content || doc.text || '');
    if (!rawSource) return [];

    const normSimple = (s) => String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const cleanedLines = rawSource
      .replace(/---\s*PAGE\s+\d+\s*(?:\/\s*\d+)?\s*---/gi, '\n')
      .split(/\r?\n/);

    const docTitleNorm = normSimple(doc.title || '');
    const seenHeadings = new Set();
    const headings = [];

    cleanedLines.forEach((line, index) => {
      const title = line.trim().replace(/^#{1,6}\s*/, '');
      if (!title || title.length < 4 || title.length > 105) return;
      if (/^[•\-*▪▫✓☐]\s+/.test(title)) return;
      if (/[.!?]$/.test(title)) return;

      const isMajorPart =
        /^(?:chapitre|partie|module|th[èe]me)\s+(?:[ivxlcdm]+|\d+)\b/i.test(title) ||
        /^(?:[IVXLCDM]{1,5})\s*[.\-–:)]\s+[A-ZÀ-Þ0-9]/.test(title) ||
        /^\d{1,2}\s*[.\-–:)]\s+[A-ZÀ-Þ]/.test(title);

      const isSubSection =
        !isMajorPart && (
          /^section\s+(?:[ivxlcdm]+|\d+)\b/i.test(title) ||
          /^[A-Z]\s*[.\-–:)]\s+[A-ZÀ-Þ]/.test(title) ||
          /^\d+\.\d+(?:\.\d+)?\s*[.\-–:)]*\s+[A-ZÀ-Þ]/.test(title)
        );

      if (!isMajorPart && !isSubSection) return;

      const cleanKey = normSimple(
        title
          .replace(/^(?:chapitre|partie|section|module|th[èe]me)\s+(?:[ivxlcdm]+|\d+)\s*[.\-–:)]*\s*/i, '')
          .replace(/^(?:[ivxlcdm]{1,5}|[a-z]|\d+(?:\.\d+){0,2})\s*[.\-–:)]\s*/i, '')
      );

      if (!cleanKey || cleanKey === docTitleNorm || seenHeadings.has(cleanKey)) return;
      if (/^(?:programme|sommaire|table des matieres|plan du cours|introduction|conclusion|bibliographie|annexes|enseignant|coordonnees)$/.test(cleanKey)) return;

      seenHeadings.add(cleanKey);
      headings.push({
        title: isMajorPart ? title : `↳ ${title}`,
        level: isMajorPart ? 1 : 2,
        lineIndex: index
      });
    });

    if (!headings.length) return [];

    return headings
      .map((heading, idx) => {
        let endLine = cleanedLines.length;
        for (let k = idx + 1; k < headings.length; k++) {
          if (heading.level === 1) {
            if (headings[k].level === 1) {
              endLine = headings[k].lineIndex;
              break;
            }
          } else {
            endLine = headings[k].lineIndex;
            break;
          }
        }
        const content = cleanedLines.slice(heading.lineIndex + 1, endLine).join('\n').replace(/\n{3,}/g, '\n\n').trim();
        return { title: heading.title, content };
      })
      .filter(ch => ch.content.length >= 60);
  }

  global.RevisoExtractors = {
    extractPdfText,
    extractTextFromFile,
    cleanExtractedDocumentText,
    getDocumentChapters
  };
  global.extractPdfText = extractPdfText;
  global.extractTextFromFile = extractTextFromFile;
  global.cleanExtractedDocumentText = cleanExtractedDocumentText;
  global.getDocumentChapters = getDocumentChapters;
})(window);