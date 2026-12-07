"""Scoped single-reference FaceID overlap math, adapted from BFS Nodes.

GPL-3.0, upstream298789326291aa514e710461c1d8e4ff77882f64.
Only tensor conditioning functions are retained; no application nodes, ArcFace,
projector discovery or downloads. See faceid-source.json and LICENSE-BFS.txt.
"""
from contextlib import contextmanager
import logging
import types
import torch
from inference_core import NativeError, check_cancel

log = logging.getLogger(__name__)
def _dbg(*args):
    pass

def _shape(value):
    return type(value).__name__

def _rotate_ref_freqs(pe, ref_len, seg_value, theta=10000.0):
    """Rotate the LAST ref_len tokens' RoPE freqs by phase = seg_value * theta^(-d/L).
    pe = (cos, sin, [split_flag]). cos/sin shape [..., T, L] or [B,H,T,L]. Returns new pe tuple.
    """
    if ref_len <= 0 or seg_value == 0.0:
        return pe
    # Pinned core #15056 replaced (cos, sin, split) by (matrix, split).
    # For LTX2.3 split RoPE the former tensors are [B,H,T,D/2] and
    # matrix is [B,T,H,D/2,2,2]. Recover that exact layout so the BFS
    # phase still restarts across each head's D/2 frequencies.
    if len(pe) == 2 and isinstance(pe[1], bool):
        matrix, split = pe
        if not split or matrix.ndim != 6 or matrix.shape[-2:] != (2, 2):
            raise NativeError("unsupported_model", "Face ID requires the LTX 2.3 split RoPE layout.")
        if ref_len > matrix.shape[1]:
            raise NativeError("invalid_reference", "Face ID reference tokens exceed the video token sequence.")
        cos = matrix[..., 0, 0].swapaxes(1, 2)
        sin = matrix[..., 1, 0].swapaxes(1, 2)
        cos, sin, _ = _rotate_ref_freqs((cos, sin, True), ref_len, seg_value, theta)
        cos, sin = cos.swapaxes(1, 2), sin.swapaxes(1, 2)
        rotated = torch.stack((cos, -sin, sin, cos), dim=-1)
        return rotated.reshape(matrix.shape), split
    cos, sin = pe[0], pe[1]
    rest = tuple(pe[2:])
    L = cos.shape[-1]
    d = torch.arange(L, device=cos.device, dtype=torch.float32)
    rate = theta ** (-d / float(L))                      # (0,1], high-freq carries the tag
    phase = (seg_value * rate)                           # [L]
    pc = phase.cos().to(cos.dtype); ps = phase.sin().to(sin.dtype)
    # index the token axis (=-2)
    idx = [slice(None)] * cos.dim()
    idx[-2] = slice(cos.shape[-2] - ref_len, cos.shape[-2])
    idx = tuple(idx)
    c0, s0 = cos[idx], sin[idx]
    cos = cos.clone(); sin = sin.clone()
    cos[idx] = c0 * pc - s0 * ps
    sin[idx] = s0 * pc + c0 * ps
    _dbg("rotate ref freqs: L", L, "ref_len", ref_len, "seg", seg_value)
    return (cos, sin, *rest)

def _install_patches(ltxv):
    if getattr(ltxv, "_id_overlap_patched", False):
        return
    orig_process_input = ltxv._process_input
    orig_prepare_ts = ltxv._prepare_timestep
    orig_prepare_pe = ltxv._prepare_positional_embeddings
    orig_process_output = ltxv._process_output

    def process_input(self, x, keyframe_idxs, denoise_mask, **kw):
        out = orig_process_input(x, keyframe_idxs, denoise_mask, **kw)
        ref_lat = kw.get("_id_ref_latent")
        if ref_lat is None:
            self._id_ref_len = 0
            return out
        try:
            from comfy.ldm.lightricks.model import latent_to_pixel_coords
            xx, pix, add = out
            is_av = isinstance(xx, (list, tuple))
            vx = xx[0] if is_av else xx
            vco = pix[0] if is_av else pix
            _dbg("process_input IN: is_av", is_av, "| vx", _shape(vx), "| vco", _shape(vco), "| ref_lat", _shape(ref_lat))
            rt, rlc = self.patchifier.patchify(ref_lat.to(dtype=vx.dtype, device=vx.device))
            rpc = latent_to_pixel_coords(latent_coords=rlc, scale_factors=self.vae_scale_factors,
                                         causal_fix=self.causal_temporal_positioning)
            rt = self.patchify_proj(rt)
            if rt.shape[0] != vx.shape[0]:
                rt = rt.expand(vx.shape[0], -1, -1)
            if rpc.shape[0] != vco.shape[0]:
                rpc = rpc.expand(vco.shape[0], *([-1] * (rpc.dim() - 1)))
            ref_len = rt.shape[1]
            self._id_target_len = vx.shape[1]                # video tokens BEFORE ref
            vx = torch.cat([vx, rt], dim=1)                  # APPEND ref after target
            vco = torch.cat([vco, rpc.to(vco)], dim=2)
            self._id_ref_len = ref_len
            add = dict(add); add["_id_ref_len"] = ref_len
            _dbg("process_input OUT: ref_len", ref_len, "| target_len", self._id_target_len,
                 "| vx", _shape(vx), "| vco", _shape(vco))
            if is_av:
                xx = [vx, xx[1]]; pix = [vco, pix[1]]
            else:
                xx, pix = vx, vco
            return xx, pix, add
        except Exception as e:
            _dbg("ERROR process_input:", repr(e), "| out", _shape(out), "| ref_lat", _shape(ref_lat))
            raise

    def prepare_timestep(self, timestep, batch_size, hidden_dtype, **kw):
        # Give the ref tokens clean (0) timestep by editing the timestep INPUT before the
        # model's per-frame compression/adaln (mirrors the audio-ref path in av_model).
        ref_len = kw.get("_id_ref_len", getattr(self, "_id_ref_len", 0))
        if ref_len:
            target_len = getattr(self, "_id_target_len", None)
            if timestep.dim() <= 1 and target_len is not None:
                timestep = timestep.view(-1, 1).expand(batch_size, target_len).contiguous()
            if timestep.dim() >= 2:
                ref_ts = torch.zeros(batch_size, ref_len, *timestep.shape[2:], device=timestep.device, dtype=timestep.dtype)
                timestep = torch.cat([timestep, ref_ts], dim=1)
            _dbg("prepare_timestep: ref_len", ref_len, "| timestep ->", _shape(timestep), "| target_len", getattr(self, "_id_target_len", None))
        return orig_prepare_ts(timestep, batch_size, hidden_dtype, **kw)

    def prepare_pe(self, pixel_coords, frame_rate, x_dtype):
        pe = orig_prepare_pe(pixel_coords, frame_rate, x_dtype)
        ref_len = getattr(self, "_id_ref_len", 0)
        seg = getattr(self, "_id_seg_value", 2.0)
        theta = getattr(self, "_id_rope_theta", 10000.0)
        if not ref_len:
            return pe
        try:
            _dbg("prepare_pe IN: pe struct", _shape(pe), "| ref_len", ref_len, "| seg", seg)
            # av returns [(v_pe, av_cross_video), (a_pe, av_cross_audio)]; v_pe = (cos, sin, split).
            if isinstance(pe, list) and len(pe) and isinstance(pe[0], (list, tuple)) and isinstance(pe[0][0], (list, tuple)):
                v_pe, cross_v = pe[0][0], pe[0][1]
                _dbg("prepare_pe: v_pe", _shape(v_pe))
                v_pe = _rotate_ref_freqs(v_pe, ref_len, seg, theta)
                pe = [(v_pe, cross_v), pe[1]]
            else:
                pe = _rotate_ref_freqs(pe, ref_len, seg, theta)
            return pe
        except Exception as e:
            _dbg("ERROR prepare_pe:", repr(e), "| pe", _shape(pe))
            raise

    def process_output(self, x, embedded_timestep, keyframe_idxs, **kw):
        ref_len = kw.get("_id_ref_len", getattr(self, "_id_ref_len", 0))
        if ref_len:
            try:
                from comfy.ldm.lightricks.av_model import CompressedTimestep
                _dbg("process_output IN: x", _shape(x), "| et", _shape(embedded_timestep), "| ref_len", ref_len)
                # trim ref tokens from the video stream
                if isinstance(x, (list, tuple)):
                    x = [x[0][:, :x[0].shape[1] - ref_len], *x[1:]]
                    import copy
                    et_list = list(embedded_timestep) if isinstance(embedded_timestep, (list, tuple)) else [embedded_timestep]
                    v_et = et_list[0]
                    if isinstance(v_et, CompressedTimestep):
                        # clone + edit slots directly (version-agnostic; some builds lack per_frame kwarg)
                        ppf = max(1, getattr(v_et, "patches_per_frame", 1) or 1)
                        n_ref_frames = max(1, ref_len // ppf)
                        v_et2 = copy.copy(v_et)
                        v_et2.data = v_et.data[:, : v_et.num_frames - n_ref_frames].contiguous()
                        v_et2.num_frames = v_et.num_frames - n_ref_frames
                        et_list[0] = v_et2
                    elif hasattr(v_et, "shape") and v_et.dim() >= 2 and v_et.shape[1] > 1:
                        et_list[0] = v_et[:, : v_et.shape[1] - ref_len]
                    embedded_timestep = et_list
                else:
                    x = x[:, :x.shape[1] - ref_len]
                    if hasattr(embedded_timestep, "shape") and embedded_timestep.dim() >= 2 and embedded_timestep.shape[1] > 1:
                        embedded_timestep = embedded_timestep[:, : embedded_timestep.shape[1] - ref_len]
                _dbg("process_output: trimmed -> x", _shape(x), "| et", _shape(embedded_timestep))
            except Exception as e:
                _dbg("ERROR process_output:", repr(e), "| x", _shape(x), "| et", _shape(embedded_timestep))
                raise
        return orig_process_output(x, embedded_timestep, keyframe_idxs, **kw)

    ltxv._process_input = types.MethodType(process_input, ltxv)
    ltxv._prepare_timestep = types.MethodType(prepare_timestep, ltxv)
    ltxv._prepare_positional_embeddings = types.MethodType(prepare_pe, ltxv)
    ltxv._process_output = types.MethodType(process_output, ltxv)
    ltxv._id_overlap_patched = True
    log.info("LTXIdentityOverlap patches installed on %s", type(ltxv).__name__)

@contextmanager
def identity_overlap(model, reference, cancel):
    """Apply on one owned model and always restore shared underlying methods."""
    check_cancel(cancel)
    if reference.ndim != 5 or reference.shape[0] != 1 or reference.shape[2] != 1:
        raise NativeError("invalid_reference", "Face ID requires one encoded reference frame.")
    clone = model.clone()
    dm = clone.model.diffusion_model
    names = ("_process_input", "_prepare_timestep", "_prepare_positional_embeddings", "_process_output",
             "_id_overlap_patched", "_id_ref_len", "_id_target_len", "_id_seg_value", "_id_rope_theta")
    if getattr(dm, "_id_overlap_patched", False):
        raise NativeError("model_conflict", "The identity model already has an active reference hook.")
    missing = object()
    previous = {name: dm.__dict__.get(name, missing) for name in names}
    clone.model_options = dict(clone.model_options)
    options = dict(clone.model_options.get("transformer_options", {}))
    # Raw encoded latent matches the trained BFS recipe; applying the ordinary
    # generated-video normalization here would change identity conditioning.
    options["_id_ref_latent"] = reference
    clone.model_options["transformer_options"] = options
    try:
        _install_patches(dm)
        dm._id_seg_value, dm._id_rope_theta = 2.0, 10000.0
        for name in names[:4]:
            bound = getattr(dm, name)
            def guarded(_self, *args, _bound=bound, **kwargs):
                check_cancel(cancel)
                return _bound(*args, **kwargs)
            setattr(dm, name, types.MethodType(guarded, dm))
        yield clone
    finally:
        for name, value in previous.items():
            if value is missing: dm.__dict__.pop(name, None)
            else: setattr(dm, name, value)
        options.pop("_id_ref_latent", None)
