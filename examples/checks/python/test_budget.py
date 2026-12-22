import pytest

def remaining(limit, spent, reserved):
    return max(0, limit - spent - reserved)

@pytest.mark.parametrize('limit,spent,reserved,expected', [(5,3,2,0),(5,2,1,2),(1,2,0,0)])
def test_call_budget(limit, spent, reserved, expected):
    assert remaining(limit, spent, reserved) == expected
