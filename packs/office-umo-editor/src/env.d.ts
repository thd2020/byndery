/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>
  export default component
}

declare module '@umoteam/editor' {
  import type { DefineComponent, Plugin } from 'vue'
  export const UmoEditor: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>
  export const UmoMenuButton: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>
  export const UmoDialog: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>
  export const UmoTooltip: DefineComponent<Record<string, unknown>, Record<string, unknown>, unknown>
  export const useUmoEditor: Plugin
  export default UmoEditor
}

declare module '@umoteam/editor/style' {}

declare module '@turbodocx/html-to-docx' {
  export interface HtmlToDocxMargins {
    top?: number
    right?: number
    bottom?: number
    left?: number
    header?: number
    footer?: number
    gutter?: number
  }
  export interface HtmlToDocxOptions {
    orientation?: 'portrait' | 'landscape'
    pageSize?: { width?: number; height?: number }
    margins?: HtmlToDocxMargins
    title?: string
    subject?: string
    creator?: string
    font?: string
    fontSize?: number
    browserLayout?: boolean
    table?: {
      row?: { cantSplit?: boolean }
      cellHeadings?: boolean
    }
    pageNumber?: boolean
    header?: boolean
    footer?: boolean
  }
  export default function HTMLtoDOCX(
    htmlString: string,
    headerHTMLString?: string | null,
    documentOptions?: HtmlToDocxOptions,
    footerHTMLString?: string | null
  ): Promise<Blob | ArrayBuffer | Uint8Array>
}

declare module 'mammoth' {
  export interface MammothResult {
    value: string
    messages: Array<{ type: string; message: string }>
  }
  export interface MammothImage {
    contentType: string
    read(encoding?: 'base64'): Promise<string>
    readAsArrayBuffer(): Promise<ArrayBuffer>
  }
  export interface MammothOptions {
    styleMap?: string[] | string
    includeDefaultStyleMap?: boolean
    convertImage?: unknown
  }
  export const images: {
    imgElement(
      fn: (image: MammothImage) => Promise<Record<string, string>>
    ): unknown
  }
  export function convertToHtml(
    input: { arrayBuffer: ArrayBuffer },
    options?: MammothOptions
  ): Promise<MammothResult>
}

declare module 'turndown-plugin-gfm' {
  import type TurndownService from 'turndown'
  export function gfm(service: TurndownService): void
  export function tables(service: TurndownService): void
  export function strikethrough(service: TurndownService): void
  export function taskListItems(service: TurndownService): void
}
