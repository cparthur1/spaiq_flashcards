// PDF Worker for background compression
importScripts('../assets/vendor/pdf.min.js');
importScripts('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js');

self.onmessage = async (e) => {
    const { file, fileName } = e.data;
    try {
        const arrayBuffer = await file.arrayBuffer();
        const pdfjsLib = self['pdfjs-dist/build/pdf'] || self.pdfjsLib;
        if (!pdfjsLib || typeof pdfjsLib.getDocument !== 'function') {
            throw new Error('Biblioteca PDF não carregada no worker.');
        }
        if (pdfjsLib.GlobalWorkerOptions) {
            pdfjsLib.GlobalWorkerOptions.workerSrc = '../assets/vendor/pdf.worker.min.js';
        }
        const { jsPDF } = self.jspdf;

        const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer, disableWorker: true, isEvalSupported: false });
        const pdf = await loadingTask.promise;
        let outPdf = null;

        for (let i = 1; i <= pdf.numPages; i++) {
            const page = await pdf.getPage(i);
            const scale = 0.65;
            const viewport = page.getViewport({ scale });
            const w = Math.max(1, Math.round(viewport.width));
            const h = Math.max(1, Math.round(viewport.height));
            const orientation = w > h ? 'l' : 'p';

            const canvas = new OffscreenCanvas(w, h);
            const context = canvas.getContext('2d');
            await page.render({ canvasContext: context, viewport }).promise;

            const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
            const reader = new FileReaderSync();
            const imgData = reader.readAsDataURL(blob);

            if (i === 1) {
                outPdf = new jsPDF({ orientation, unit: 'px', format: [w, h], hotfixes: ['px_scaling'] });
            } else {
                outPdf.addPage([w, h], orientation);
            }
            outPdf.addImage(imgData, 'JPEG', 0, 0, w, h);

            if (typeof page.cleanup === 'function') {
                page.cleanup();
            }
        }

        if (!outPdf) {
            throw new Error('O PDF não possui páginas válidas.');
        }

        const finalBlob = outPdf.output('blob');
        self.postMessage({ success: true, blob: finalBlob, fileName });
    } catch (err) {
        self.postMessage({ success: false, error: err?.message || 'Erro ao comprimir PDF', fileName });
    }
};
