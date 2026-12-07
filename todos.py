import tokenize
from io import BytesIO


def todos(code: str) -> list[str]:
    """Extract TODO comments from code, ignoring those inside string literals."""
    results = []
    tokens = tokenize.tokenize(BytesIO(code.encode("utf-8")).readline)

    for tok in tokens:
        if tok.type == tokenize.COMMENT:
            comment = tok.string
            if comment.lstrip().startswith("# TODO:"):
                # Extract text after "# TODO:" and strip whitespace
                todo_text = comment.split("# TODO:", 1)[1].strip()
                results.append(todo_text)

    return results