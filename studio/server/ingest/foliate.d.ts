declare module 'foliate-js/epub.js' {
  type Localized = string | Record<string, string>
  type Author = Localized | { name: Localized; role?: string[] }

  export class EPUB {
    constructor(loader: {
      loadText: (href: string) => Promise<string | null>
      loadBlob: (href: string) => Promise<Blob | null>
      getSize: (href: string) => number
    })
    init(): Promise<this>
    destroy(): void
    resolveCFI(cfi: string): { index: number; anchor(doc: Document): Range }
    resources: {
      spine: { idref: string }[]
      cfis: string[]
      getItemByID(id: string): { href: string; mediaType: string } | undefined
    }
    sections: { id: string; cfi: string; createDocument(): Promise<Document>; resolveHref(href: string): string }[]
    metadata: { title?: Localized; author?: Author | Author[] }
  }
}

declare module 'foliate-js/epubcfi.js' {
  export function fromRange(range: Range): string
  export function joinIndir(...cfis: string[]): string
}
