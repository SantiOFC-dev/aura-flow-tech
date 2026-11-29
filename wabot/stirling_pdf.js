/**
 * AuraFlow Stirling PDF API Client for WaBot
 * Conecta el bot de WhatsApp con Stirling PDF Studio (puerto 8085)
 * Soporta compresión, marcas de agua, cifrado, conversión a Word/imagen, unión y conteo de páginas.
 */

const STIRLING_URL = process.env.STIRLING_URL || 'http://127.0.0.1:8085';
const STIRLING_API_KEY = process.env.STIRLING_API_KEY || 'a71bb7bb-e371-4a42-864f-6071ac594d33';

async function callStirlingApi(endpoint, formData, timeoutMs = 60000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${STIRLING_URL}${endpoint}`, {
      method: 'POST',
      headers: {
        'X-API-KEY': STIRLING_API_KEY
      },
      body: formData,
      signal: controller.signal
    });

    if (!res.ok) {
      const errText = await res.text();
      let parsedErr = errText;
      try {
        const json = JSON.parse(errText);
        parsedErr = json.message || json.detail || json.error || errText;
      } catch (e) {}
      throw new Error(`Stirling PDF error (${res.status}): ${parsedErr}`);
    }

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      return await res.json();
    }
    const arrayBuf = await res.arrayBuffer();
    return Buffer.from(arrayBuf);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Obtener número de páginas de un PDF
 */
async function getPageCount(pdfBuffer) {
  const form = new FormData();
  form.append('fileInput', new Blob([pdfBuffer], { type: 'application/pdf' }), 'document.pdf');
  const res = await callStirlingApi('/api/v1/analysis/page-count', form, 15000);
  return res?.pageCount || 1;
}

/**
 * Comprimir / Optimizar un PDF
 * @param {Buffer} pdfBuffer
 * @param {number} optimizeLevel (1 al 9, default 5)
 */
async function compressPdf(pdfBuffer, optimizeLevel = 5) {
  const form = new FormData();
  form.append('fileInput', new Blob([pdfBuffer], { type: 'application/pdf' }), 'document.pdf');
  form.append('optimizeLevel', String(optimizeLevel));
  form.append('linearize', 'false');
  form.append('normalize', 'false');
  form.append('grayscale', 'false');

  const resultBuf = await callStirlingApi('/api/v1/misc/compress-pdf', form, 60000);
  return resultBuf;
}

/**
 * Agregar marca de agua a un PDF
 * @param {Buffer} pdfBuffer
 * @param {string} watermarkText (ej: "AURAFLOW TECH", "CONFIDENCIAL", "COPIA")
 * @param {Object} opts
 */
async function addWatermark(pdfBuffer, watermarkText = 'AURAFLOW TECH', opts = {}) {
  const form = new FormData();
  form.append('fileInput', new Blob([pdfBuffer], { type: 'application/pdf' }), 'document.pdf');
  form.append('watermarkType', 'text');
  form.append('watermarkText', watermarkText);
  form.append('fontSize', String(opts.fontSize || 26));
  form.append('opacity', String(opts.opacity || 0.35));
  form.append('rotation', String(opts.rotation || 45));
  form.append('customColor', opts.customColor || '#00a86b');
  form.append('alphabet', 'roman');
  form.append('widthSpacer', '60');
  form.append('heightSpacer', '60');

  return await callStirlingApi('/api/v1/security/add-watermark', form, 45000);
}

/**
 * Proteger PDF con contraseña (AES-256)
 * @param {Buffer} pdfBuffer
 * @param {string} password
 */
async function addPassword(pdfBuffer, password) {
  if (!password) throw new Error('Debes indicar la contraseña para proteger el PDF');
  const form = new FormData();
  form.append('fileInput', new Blob([pdfBuffer], { type: 'application/pdf' }), 'document.pdf');
  form.append('password', password);
  form.append('keyLength', '256');

  return await callStirlingApi('/api/v1/security/add-password', form, 30000);
}

/**
 * Desbloquear / Quitar contraseña de un PDF
 * @param {Buffer} pdfBuffer
 * @param {string} password
 */
async function removePassword(pdfBuffer, password) {
  if (!password) throw new Error('Debes indicar la contraseña actual del documento');
  const form = new FormData();
  form.append('fileInput', new Blob([pdfBuffer], { type: 'application/pdf' }), 'document.pdf');
  form.append('password', password);

  return await callStirlingApi('/api/v1/security/remove-password', form, 30000);
}

/**
 * Convertir PDF a documento Word (.docx)
 * @param {Buffer} pdfBuffer
 */
async function pdfToWord(pdfBuffer) {
  const form = new FormData();
  form.append('fileInput', new Blob([pdfBuffer], { type: 'application/pdf' }), 'document.pdf');
  form.append('outputFormat', 'docx');

  return await callStirlingApi('/api/v1/convert/pdf/word', form, 90000);
}

/**
 * Convertir primera página de un PDF a imagen PNG
 * @param {Buffer} pdfBuffer
 */
async function pdfToImage(pdfBuffer) {
  const form = new FormData();
  form.append('fileInput', new Blob([pdfBuffer], { type: 'application/pdf' }), 'document.pdf');
  form.append('singleOrMultiple', 'single');
  form.append('imageFormat', 'png');
  form.append('colorType', 'color');
  form.append('dpi', '150');
  form.append('pageNumbers', '1');

  return await callStirlingApi('/api/v1/convert/pdf/img', form, 45000);
}

/**
 * Convertir imágenes en un PDF
 * @param {Buffer[]} imageBuffers
 */
async function imagesToPdf(imageBuffers) {
  if (!Array.isArray(imageBuffers) || imageBuffers.length === 0) {
    throw new Error('Se requiere al menos una imagen para crear el PDF');
  }

  const form = new FormData();
  imageBuffers.forEach((buf, i) => {
    form.append('fileInput', new Blob([buf], { type: 'image/jpeg' }), `image_${i + 1}.jpg`);
  });
  form.append('fitOption', 'maintainAspectRatio');
  form.append('colorType', 'color');
  form.append('autoRotate', 'true');

  return await callStirlingApi('/api/v1/convert/img/pdf', form, 60000);
}

/**
 * Fusionar múltiples PDFs en uno solo
 * @param {Buffer[]} pdfBuffers
 */
async function mergePdfs(pdfBuffers) {
  if (!Array.isArray(pdfBuffers) || pdfBuffers.length < 2) {
    throw new Error('Se requieren al menos 2 PDFs para fusionar');
  }

  const form = new FormData();
  pdfBuffers.forEach((buf, i) => {
    form.append('fileInput', new Blob([buf], { type: 'application/pdf' }), `doc_${i + 1}.pdf`);
  });
  form.append('sortType', 'orderProvided');
  form.append('removeCertSign', 'true');
  form.append('generateToc', 'false');

  return await callStirlingApi('/api/v1/general/merge-pdfs', form, 60000);
}

module.exports = {
  getPageCount,
  compressPdf,
  addWatermark,
  addPassword,
  removePassword,
  pdfToWord,
  pdfToImage,
  imagesToPdf,
  mergePdfs,
};
