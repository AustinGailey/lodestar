/**
 * The docs connector's tool-neutral shapes (docs/docs-connector.md, decision 0019). A source reads
 * documents from one documentation tool and returns them in these shapes; the importer and the
 * flag rules know nothing about the tool behind them. `notion` is the first source. Another tool
 * is a second implementation of `DocsSource`, as decision 0004 asks of every connector.
 *
 * A source only reads. There is no method here that could create, change or delete a document.
 */

/** What a listing says about one document, without its text. */
export interface SourceDocRef {
  /** The tool's own id for the document, in one canonical spelling. */
  id: string;
  /** The id of the document this one sits under, when the tool says so. */
  parentId?: string;
  /** True when the document is in the tool's trash. Trashed documents are not imported. */
  trashed: boolean;
}

/** One document as read from the tool. */
export interface SourceDoc extends SourceDocRef {
  /** A link back to the original, for provenance. */
  url: string;
  title: string;
  /** The tool's version marker for this content. Opaque: only compared for equality. */
  version: string;
  /** When the document was last edited, as an ISO timestamp. Undefined when the tool does not say. */
  editedAt?: string;
  /** The text, as markdown. */
  body: string;
  /** True when the tool returned only part of the text. The row is marked, never passed off as whole. */
  truncated: boolean;
}

export interface DocsPage {
  docs: SourceDocRef[];
  /** Pass it back to read the next page. Absent on the last page. */
  next?: string;
}

export interface DocsSource {
  /** Stored in `sot_docs.source` and at the front of `sot_docs.path`. Lower-case letters and digits. */
  readonly name: string;
  /** One page of the documents the source can see. */
  listDocs(cursor?: string): Promise<DocsPage>;
  getDoc(id: string): Promise<SourceDoc>;
}

/**
 * A read that failed. The message is safe to print: it never holds the token, a response body, a
 * title, a URL or a source id.
 */
export class DocsSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocsSourceError';
  }
}
