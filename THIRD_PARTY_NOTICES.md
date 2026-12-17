# Third-party notices

The MIT licence in [LICENSE](LICENSE) covers the code of this repository. The items below keep
their own licences.

## Food data

The repository and the Docker image do not include the food datasets. An installation loads
them. The code names three Open Food Facts products, with their barcodes and energy values, to
check a download.

### Open Food Facts

Packaged foods come from [Open Food Facts](https://world.openfoodfacts.org). The database is
licensed under the [Open Database License 1.0](https://opendatacommons.org/licenses/odbl/1-0/), and
its contents under the [Database Contents License](https://opendatacommons.org/licenses/dbcl/1-0/).
The worker downloads the public export and the daily changes, and the server asks the Open Food
Facts API for a barcode that is not in the local data.

If you give a database that contains this data to someone else, read the Open Database License
first. It asks for attribution, and it has share-alike terms for databases derived from the data.

### CoFID labelling dataset

Generic foods come from the UK Composition of Foods Integrated Dataset (CoFID) Labelling dataset
2021, Quadram Institute Bioscience, licensed under
[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). The licence does not allow
commercial use. The operator downloads the file from
[Quadram](https://fnnbri.quadram.ac.uk/labelling/) and imports it. The import is optional.

macros changes the data when it imports it: starch is left out, missing kcal or kJ values are
derived, trace values count as 0, whitespace in names is tidied, and values are rounded for
display.

The spreadsheets in `server/test/fixtures/cofid/` have the layout of the dataset with hand-written
rows. They contain no row of the dataset.

### Do not mix the two when you redistribute

The two data licences have different share-alike terms. Running both in your own installation is
ordinary use. Before you give a database with both to someone else, read both licences.

## Fonts

The web app bundles [Geist Mono](https://github.com/vercel/geist-font) through
`@fontsource/geist-mono`, under the SIL Open Font License 1.1.

## Software in the Docker image

The image is built on the official Node image for Alpine Linux, and adds `poppler-utils`
(`pdftotext`), which is licensed under GPL-2.0-or-later. The server runs it as a separate program
to read nutrition PDFs. If you distribute the image, the licences of the software in it apply,
including the GPL for Poppler.

## Libraries

The JavaScript and TypeScript dependencies are listed in `pnpm-lock.yaml`, with their licences in
each package. Most have the MIT, Apache-2.0, ISC or BSD licence. This table names some with other
terms. It is not a complete list:

| Package | Licence | Use |
|---|---|---|
| `lightningcss` | MPL-2.0 | Build tool for the web app. |
| `caniuse-lite` | CC-BY-4.0 | Browser data used by the build tools. |
| `zxing-wasm` | MIT, and Apache-2.0 for the ZXing-C++ library it contains | Barcode scanning in the web app. |

The iPhone app uses only Apple frameworks.
