"""Optional local prompt rewriting using the selected full text encoder."""
import re
import time

from inference_core import NativeError, check_cancel

SYSTEM = """Expand the user's image or video description into one clear, concrete paragraph.
Preserve every requested subject, action, style, composition, camera movement and quoted dialogue.
Do not invent people, dialogue, camera movements, cuts, or reference inputs. Keep exact Image1,
Video1 and Audio1 style reference tokens unchanged. If an image is supplied it is the first
frame: preserve its appearance and describe the requested motion. For video, integrate natural
environmental sounds when appropriate; for an image, describe only visible details.
Use roughly 80 to 160 words, less when the request is already detailed. Do not explain your work
or reveal reasoning. Return ONLY <final_prompt>the finished paragraph</final_prompt>."""


def final_prompt(text, original):
    if not isinstance(text, str) or len(text) > 64000:
        return None
    # Some Qwen decoders retain this exact assistant role boundary. Strip only
    # the anchored protocol header, never arbitrary prose before the answer.
    text = re.sub(r"\A<\|im_start\|>assistant\r?\n", "", text.strip(), count=1)
    # A complete thought may precede the final answer, but is never returned.
    if "</think>" in text:
        text = text.rsplit("</think>", 1)[1]
    if "<|channel>final" in text:
        text = text.rsplit("<|channel>final", 1)[1]
    text = re.sub(r"(?:<\|im_end\|>|<turn\|>|<\|endoftext\|>|<eos>|<\|end_of_turn\|>)\s*$", "", text.strip()).strip()
    match = re.fullmatch(r"<final_prompt>\s*(.*?)\s*</final_prompt>", text, re.DOTALL)
    if not match:
        return None
    result = match.group(1).strip()
    if not result or len(result) > 16000 or re.search(r"</?(?:think|final_prompt)>|<\|[^>]*>|```", result):
        return None
    references = r"\b(?:Image|Video|Audio)[1-9]\d*\b"
    if set(re.findall(references, result)) != set(re.findall(references, original)):
        return None
    return result


def enhance_prompt(clip, prompt, engine, cancel, progress, *, seed=0, image=None):
    if engine != "krea2" or not callable(getattr(clip, "generate", None)):
        raise NativeError("enhance_unavailable", "This text encoder cannot enhance prompts. Turn Enhance off to generate.")
    check_cancel(cancel)
    import comfy.utils
    previous_hook = comfy.utils.PROGRESS_BAR_HOOK
    last_progress = None

    def hook(value, total, _preview=None, **_kwargs):
        nonlocal last_progress
        check_cancel(cancel)
        now = time.monotonic()
        if last_progress is None or now - last_progress >= 0.25 or value == total:
            progress("enhancing-prompt", value, total)
            last_progress = now

    comfy.utils.PROGRESS_BAR_HOOK = hook
    try:
        for attempt, budget in enumerate((768, 1536)):
            check_cancel(cancel)
            progress("enhancing-prompt", 0, budget)
            instruction = SYSTEM + ("\nThe previous answer was incomplete. Output the complete tagged paragraph immediately." if attempt else "")
            request = "Image request:\n" + prompt
            formatted = f"<|im_start|>system\n{instruction}<|im_end|>\n<|im_start|>user\n{request}<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n"
            tokens = clip.tokenize(formatted, image=image, skip_template=True, min_length=1, thinking=False)
            generated = clip.generate(tokens, do_sample=True, max_length=budget, temperature=0.7,
                top_k=64, top_p=0.95, min_p=0.05, repetition_penalty=1.05, presence_penalty=0.0,
                seed=seed + attempt, mtp=False)
            check_cancel(cancel)
            result = final_prompt(clip.decode(generated, skip_special_tokens=False), prompt)
            if result:
                return result
        raise NativeError("enhance_incomplete", "Prompt enhancement did not return a complete prompt. Try again or turn Enhance off.")
    except NativeError:
        raise
    except Exception as error:
        check_cancel(cancel)
        raise NativeError("enhance_failed", "The selected text encoder could not enhance this prompt. Turn Enhance off to generate.") from error
    finally:
        comfy.utils.PROGRESS_BAR_HOOK = previous_hook
