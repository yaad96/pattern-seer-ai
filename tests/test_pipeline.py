from types import SimpleNamespace

import pytest

from app.pipeline import JobError, JobManager, _clamp_resolution, _nearest_ratio, design_auto_aspect
from app.providers.base import ModelInfo
from app.schemas import CONCRETE_ASPECT_RATIOS, DesignOptions, DesignView, RenderStyle
from app.storage import JobStore
from tests.conftest import make_settings


@pytest.mark.parametrize(
    ("requested", "supported", "expected"),
    [
        ("2K", ("1K", "2K", "4K"), "2K"),
        ("4K", ("1K", "2K"), "2K"),
        ("1K", ("2K", "4K"), "2K"),
        ("4K", ("1K",), "1K"),
    ],
)
def test_clamp_resolution(requested, supported, expected):
    assert _clamp_resolution(requested, supported) == expected


@pytest.mark.parametrize(
    ("ratio", "expected"),
    [(1.0, "1:1"), (0.8, "4:5"), (0.75, "3:4"), (1.78, "16:9"), (2.4, "21:9"), (0.3, "9:16")],
)
def test_nearest_ratio(ratio, expected):
    assert _nearest_ratio(ratio, CONCRETE_ASPECT_RATIOS) == expected


def test_design_auto_aspect():
    assert design_auto_aspect(DesignOptions(render_style=RenderStyle.PATTERN)) == "1:1"
    assert design_auto_aspect(DesignOptions(view=DesignView.FRONT_BACK)) == "16:9"
    assert design_auto_aspect(DesignOptions(view=DesignView.FRONT, render_style=RenderStyle.MOCKUP)) == "4:5"
    assert design_auto_aspect(DesignOptions(view=DesignView.BACK, render_style=RenderStyle.FLAT)) == "3:4"


class FakeProvider:
    name = "fake"
    label = "Fake"

    def models(self):
        return [
            ModelInfo(
                id="fixed-1",
                label="Fixed sizes",
                resolutions=("1K",),
                aspect_ratios=("1:1", "3:2", "2:3"),
                max_input_images=2,
                supports_transparent=False,
            )
        ]

    def default_model(self):
        return "fixed-1"

    async def generate(self, req):  # pragma: no cover - not used
        raise NotImplementedError


def manager(tmp_path) -> JobManager:
    registry = SimpleNamespace(get_image_provider=lambda name: FakeProvider())
    settings = make_settings(tmp_path)
    return JobManager(settings, JobStore(settings.output_dir), registry)  # type: ignore[arg-type]


def test_resolve_clamps_unsupported_requests_with_warnings(tmp_path):
    r = manager(tmp_path)._resolve(None, None, "16:9", 1.0, "4K", "transparent", image_count=1)
    assert (r.aspect_ratio, r.resolution, r.background) == ("3:2", "1K", "opaque")
    assert len(r.warnings) == 3


def test_resolve_auto_ratio_uses_model_ratios(tmp_path):
    r = manager(tmp_path)._resolve(None, None, "auto", 0.7, "1K", "white", image_count=0)
    assert r.aspect_ratio == "2:3" and r.warnings == []


def test_resolve_rejects_unknown_model_and_too_many_images(tmp_path):
    m = manager(tmp_path)
    with pytest.raises(JobError):
        m._resolve(None, "nope", "auto", 1.0, "1K", "white", image_count=0)
    with pytest.raises(JobError):
        m._resolve(None, None, "auto", 1.0, "1K", "white", image_count=3)


def test_delete_cleans_vector_locks_and_opened(tmp_path):
    import asyncio
    from app.schemas import Job, JobKind, JobStatus
    from app.storage import new_job_id, utcnow_iso

    m = manager(tmp_path)
    now = utcnow_iso()
    job_a = Job(id=new_job_id(), kind=JobKind.RECREATE, status=JobStatus.SUCCEEDED, created_at=now, updated_at=now, options={})
    job_b = Job(id=new_job_id(), kind=JobKind.RECREATE, status=JobStatus.SUCCEEDED, created_at=now, updated_at=now, options={})
    m.store.save(job_a)
    m.store.save(job_b)
    assert m.get(job_a.id) is not None
    assert m.get(job_b.id) is not None
    m._vector_locks[(job_a.id, 1, "detailed")] = asyncio.Lock()
    m._vector_locks[(job_a.id, 1, "print-png")] = asyncio.Lock()
    m._vector_locks[(job_b.id, 1, "detailed")] = asyncio.Lock()

    assert m.delete(job_a.id) is True
    assert job_a.id not in m._opened
    assert all(k[0] != job_a.id for k in m._vector_locks)
    assert job_b.id in m._opened
    assert (job_b.id, 1, "detailed") in m._vector_locks


def test_remember_evicts_finished_jobs_behind_running(tmp_path, monkeypatch):
    import app.pipeline as pipeline_mod
    from app.schemas import Job, JobKind, JobStatus
    from app.storage import utcnow_iso

    monkeypatch.setattr(pipeline_mod, "JOB_CACHE_SIZE", 2)
    m = manager(tmp_path)
    now = utcnow_iso()
    running = Job(id="20261212-000001-000001", kind=JobKind.RECREATE, status=JobStatus.RUNNING, created_at=now, updated_at=now, options={})
    done_1 = Job(id="20261212-000002-000002", kind=JobKind.RECREATE, status=JobStatus.SUCCEEDED, created_at=now, updated_at=now, options={})
    done_2 = Job(id="20261212-000003-000003", kind=JobKind.RECREATE, status=JobStatus.SUCCEEDED, created_at=now, updated_at=now, options={})

    m._running.add(running.id)
    m._remember(running)
    m._remember(done_1)
    m._remember(done_2)
    assert running.id in m._cache
    assert done_1.id not in m._cache
    assert done_2.id in m._cache
    assert len(m._cache) == 2
