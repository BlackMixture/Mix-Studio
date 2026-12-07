7-Zip 21.07 — Windows archive extractor

Copyright (c) 1999-2021 Igor Pavlov
Official project: https://www.7-zip.org/
Official source repository: https://github.com/ip7z/7zip

Mix Studio uses the unmodified Windows x64 7za.exe distributed by the
7zip-bin 5.2.0 npm package. Its binary banner identifies 7-Zip 21.07.
The npm wrapper's MIT license is separate from the extractor's licenses.

LICENSE.txt contains the exact component notices from the official 21.07
source. COPYING.txt contains the full GNU Lesser General Public License 2.1.
Keep the component notices, including the source's BSD and unRAR notices,
with this distribution. See those files for their terms and scope.

7zip-21.07-source.tar.gz is an unmodified archive of the official 21.07 tag,
commit f19f813537c7aea1c20749c914e756b54a9c3cf5. It contains the source and
upstream build files; no Mix Studio code or user data is included. Archive
and notice source URLs, byte lengths and SHA-256 hashes are recorded in
provenance.json. The source was obtained from the official repository because
the historical https://www.7-zip.org/a/7z2107-src.7z URL returned HTTP 404.

These files are installed as ordinary readable files in
resources/third-party/7zip-21.07, outside app.asar. The archive can be opened
with a compatible archive tool. This source describes Windows 7-Zip 21.07;
it does not describe the older p7zip ports for other operating systems.
