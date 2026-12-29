"""Run the private worker with a synthetic lost response after sandbox commit."""

from runpy import run_module

from myproject_kb.travel_ticket import Sandbox

deliver = Sandbox.deliver


def drop_delivered_response(self, row):
    deliver(self, row)
    raise TimeoutError("Synthetic sandbox reply lost after commit")


Sandbox.deliver = drop_delivered_response
run_module("myproject_kb.internal_request", run_name="__main__")
