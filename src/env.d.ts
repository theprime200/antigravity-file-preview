declare module 'pdfjs-dist/build/pdf.mjs' {
  export function getDocument(src: unknown): {
    promise: Promise<{
      numPages: number;
      getPage(num: number): Promise<{
        getViewport(opts: { scale: number; rotation?: number }): { width: number; height: number };
        render(opts: { canvasContext: CanvasRenderingContext2D; viewport: unknown }): {
          promise: Promise<void>;
          cancel(): void;
        };
        getTextContent(): Promise<unknown>;
      }>;
      destroy(): Promise<void>;
    }>;
  };
  export class TextLayer {
    constructor(params: {
      textContentSource: unknown;
      container: HTMLElement;
      viewport: unknown;
    });
    render(): Promise<void>;
    cancel(): void;
  }
}

declare module 'pdfjs-dist/build/pdf.worker.mjs' {
  export const WorkerMessageHandler: unknown;
}
