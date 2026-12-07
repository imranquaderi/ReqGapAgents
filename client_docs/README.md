# client_docs

Put the client's documentation here. The Extractor reads everything in this folder
(including subfolders) with `node scripts/parse_docs.cjs`.

| Format | Supported | Notes |
|---|---|---|
| `.md`, `.txt` | Yes | Headings, lists, tables, `US-07`-style IDs and "Acceptance criteria" sections are recognized |
| `.docx` | Yes | Heading styles, lists and tables. Images/diagrams, footnotes and comments are listed for manual review |
| `.xlsx` | Yes | Each sheet's first row is the header; each row becomes a source |
| `.csv` | Yes | Jira exports work; an `ID`/`Key`/`Issue key` column is used as the client ID |
| `.pdf`, images, `.doc`, `.pptx` | No | Listed as unprocessed for a human. Add a `.docx` or `.md` version if you can |

Tips
- Keep the client's file names and IDs as they are; IDs and locations are traced back to them.
- One version per document. If you replace a document, remove the old one, or both will be
  extracted and flagged as contradictions.
- If the client has agreed which document wins in a conflict, or what "should" means, put that in
  `run_config.json` -> `spec_conventions`.

This folder's contents are confidential client material and are not committed to git
(see `.gitignore`); only this README is tracked.
