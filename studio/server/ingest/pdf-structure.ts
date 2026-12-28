import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNull, PDFNumber, PDFRef, PDFStream } from 'pdf-lib'

type Structure = { damagedTree: boolean; badContents: Set<string> }

// PDF.js may treat a missing Contents object as a blank page. Check the actual
// object references separately, and key the result by PDF.js's page reference.
export async function inspectPdfStructure(bytes: Uint8Array): Promise<Structure | undefined> {
  try {
    const { catalog, context } = await PDFDocument.load(bytes, { updateMetadata: false })
    const kidsName = PDFName.of('Kids')
    const countName = PDFName.of('Count')
    const typeName = PDFName.of('Type')
    const pageName = PDFName.of('Page')
    const contentsName = PDFName.of('Contents')
    const seen = new Set<PDFDict>()
    const badContents = new Set<string>()
    let damagedTree = false

    const visit = (ref: PDFRef, depth: number): number => {
      const node = context.lookup(ref)
      if (!(node instanceof PDFDict) || seen.has(node) || depth > 128) {
        damagedTree = true
        return 0
      }
      seen.add(node)
      if (node.get(typeName) === pageName) {
        const raw = node.get(contentsName)
        if (raw !== undefined) {
          const contents = context.lookup(raw)
          const valid = contents instanceof PDFStream || contents === PDFNull || (contents instanceof PDFArray
            && contents.asArray().every((value) => context.lookup(value) instanceof PDFStream))
          if (!valid) badContents.add(`${ref.objectNumber}:${ref.generationNumber}`)
        }
        return 1
      }

      const kids = context.lookup(node.get(kidsName))
      if (!(kids instanceof PDFArray)) {
        damagedTree = true
        return 0
      }
      let actual = 0
      for (const kid of kids.asArray()) {
        if (kid instanceof PDFRef) actual += visit(kid, depth + 1)
        else damagedTree = true
      }
      const declared = context.lookup(node.get(countName))
      if (!(declared instanceof PDFNumber) || declared.asNumber() !== actual) damagedTree = true
      return actual
    }
    const root = catalog.get(PDFName.of('Pages'))
    if (root instanceof PDFRef) visit(root, 0)
    else damagedTree = true
    return { damagedTree, badContents }
  } catch {
    return undefined
  }
}
