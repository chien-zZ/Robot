import io
import json
import sys

from pypdf import Configuration, PdfReader, apply_configuration

from .parsing import MAX_BYTES, MAX_PAGES, MAX_TEXT


def main() -> None:
    options = Configuration(
        maximum_declared_stream_length=MAX_BYTES,
        array_based_stream_maximum_output_length=MAX_BYTES,
        lzw_maximum_output_length=MAX_BYTES,
        run_length_maximum_output_length=MAX_BYTES,
        zlib_maximum_output_length=MAX_BYTES,
        brotli_maximum_output_length=MAX_BYTES,
        stream_decoding_work_maximum_length=4 * MAX_BYTES,
        stream_parsing_work_maximum_count=100_000,
        page_tree_maximum_entries=200,
        page_tree_maximum_page_entries=10_000,
        xform_maximum_invocations_per_extraction=64,
        jbig2dec_binary=None,
        disable_legacy_handling=True,
    )
    data = sys.stdin.buffer.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("PDF exceeds byte limit")
    pages = []
    total = 0
    with apply_configuration(options):
        reader = PdfReader(io.BytesIO(data), strict=True)
        if reader.is_encrypted or len(reader.pages) > MAX_PAGES:
            raise ValueError("Encrypted or oversized PDF")
        for page in reader.pages:
            text = page.extract_text()
            total += len(text)
            if total > MAX_TEXT:
                raise ValueError("PDF exceeds text limit")
            pages.append(text)
    sys.stdout.write(json.dumps(pages))


if __name__ == "__main__":
    main()
