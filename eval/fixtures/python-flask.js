/**
 * Fixture: Python Flask service.
 *
 * Traps:
 *  - relative imports (`from . import db`, `from .models import User`) and absolute (`from app.services import billing`)
 *  - `from app.services import billing` imports a SUBMODULE (app/services/billing.py)
 *  - `__all__` restricts exports in app/models.py; private `_helpers` excluded
 *  - multi-line parenthesised import
 *  - env vars via os.getenv / os.environ[...] / os.environ.get
 *  - entry point manage.py with `if __name__ == "__main__"`
 *  - planted FIXME: invoices rounded with float math
 *  - uncommitted work in app/services/billing.py (proration TODO)
 */

export const files = {
  'requirements.txt': `flask==3.0.3
sqlalchemy>=2.0
requests~=2.31
pytest==8.2.0
`,

  'README.md': `# Invoicer

Small Flask service that creates invoices for customers and emails them.
`,

  'manage.py': `import os
from app import create_app

app = create_app()

if __name__ == "__main__":
    app.run(port=int(os.getenv("PORT", "5000")))
`,

  'app/__init__.py': `import os
from flask import Flask
from . import db


def create_app():
    app = Flask(__name__)
    app.config["SECRET_KEY"] = os.environ["SECRET_KEY"]
    db.init_db(os.environ.get("DATABASE_URL", "sqlite:///invoicer.db"))
    from .routes import bp
    app.register_blueprint(bp)
    return app
`,

  'app/db.py': `from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

engine = None
Session = None


def init_db(url):
    global engine, Session
    engine = create_engine(url)
    Session = sessionmaker(bind=engine)


def get_session():
    return Session()
`,

  'app/models.py': `from dataclasses import dataclass

__all__ = ["Customer", "Invoice"]


@dataclass
class Customer:
    id: int
    email: str


@dataclass
class Invoice:
    id: int
    customer_id: int
    amount: float

    def total_with_tax(self, rate):
        return self.amount * (1 + rate)


def _helpers():
    return None
`,

  'app/routes.py': `from flask import Blueprint, jsonify, request
from .models import (
    Customer,
    Invoice,
)
from app.services import billing
from . import db

bp = Blueprint("api", __name__)


@bp.post("/invoices")
def create_invoice():
    payload = request.get_json()
    invoice = billing.create_invoice(Customer(payload["customer_id"], payload["email"]), payload["amount"])
    return jsonify(invoice.__dict__), 201


@bp.get("/health")
def health():
    db.get_session()
    return {"ok": True}
`,

  'app/services/__init__.py': ``,

  'app/services/billing.py': `import requests
from app.models import Invoice

TAX_RATE = 0.2
MAILER_URL = "https://mailer.example.com/send"


def create_invoice(customer, amount):
    # FIXME: amounts use float math, so invoice totals are sometimes off by a cent
    invoice = Invoice(id=0, customer_id=customer.id, amount=round(amount * (1 + TAX_RATE), 2))
    send_invoice_email(customer.email, invoice)
    return invoice


def send_invoice_email(email, invoice):
    requests.post(MAILER_URL, json={"to": email, "amount": invoice.amount})
`,

  'tests/test_billing.py': `from app.services.billing import create_invoice
from app.models import Customer


def test_create_invoice_adds_tax():
    invoice = create_invoice(Customer(1, "a@example.com"), 100)
    assert invoice.amount == 120
`
};

export const git = {
  commits: [
    { message: 'Flask app skeleton with SQLAlchemy session', files: ['requirements.txt', 'README.md', 'manage.py', 'app/__init__.py', 'app/db.py'] },
    { message: 'Add models and invoice routes', files: ['app/models.py', 'app/routes.py', 'app/services/__init__.py'] },
    { message: 'Add billing service with email sending', files: ['app/services/billing.py', 'tests/test_billing.py'] }
  ],
  uncommitted: {
    'app/services/billing.py': (content) => content + `

def prorate(amount, days_used, days_in_period):
    # TODO: proration for mid-cycle plan changes - finish rounding rules and add tests
    return amount * days_used / days_in_period
`
  }
};

/**
 * Second stage: proration is committed; a new reports module is being written.
 */
export const next = {
  commit: 'Add proration helper',
  uncommitted: {
    'app/services/reports.py': () => `from app.services.billing import TAX_RATE
from app.models import Invoice


def monthly_revenue(invoices):
    # TODO: group by month once invoices carry a created_at date
    return sum(i.amount for i in invoices) / (1 + TAX_RATE)
`
  },
  expected: {
    top_god_node: 'app/models.py',
    files_add: {
      'app/services/reports.py': { exports: ['monthly_revenue'], depends_on: ['app/models.py', 'app/services/billing.py'], packages: [] }
    },
    must_mention: [
      { id: 'reports-wip', why: 'new uncommitted reports module', field: 'task_state', any: ['report', 'revenue'] }
    ],
    must_not_mention: [],
    continue_here_file_any: ['app/services/reports.py']
  }
};

export const expected = {
  name: null, // no manifest name; directory name is used
  entry_points: ['manage.py'],
  environment_vars: ['DATABASE_URL', 'PORT', 'SECRET_KEY'],
  stack_must_include: ['Python', 'Flask', 'SQLAlchemy', 'requests', 'pytest'],
  files: {
    'manage.py': { exports: ['app'], depends_on: ['app/__init__.py'], packages: [] },
    'app/__init__.py': { exports: ['create_app'], depends_on: ['app/db.py', 'app/routes.py'], packages: ['flask'] },
    'app/db.py': { exports: ['engine', 'Session', 'init_db', 'get_session'], depends_on: [], packages: ['sqlalchemy'] },
    'app/models.py': { exports: ['Customer', 'Invoice'], depends_on: [], packages: [] },
    'app/routes.py': { exports: ['bp', 'create_invoice', 'health'], depends_on: ['app/db.py', 'app/models.py', 'app/services/billing.py'], packages: ['flask'] },
    'app/services/__init__.py': { exports: [], depends_on: [], packages: [] },
    'app/services/billing.py': { exports: ['create_invoice', 'send_invoice_email', 'prorate', 'TAX_RATE', 'MAILER_URL'], depends_on: ['app/models.py'], packages: ['requests'] },
    'tests/test_billing.py': { exports: ['test_create_invoice_adds_tax'], depends_on: ['app/models.py', 'app/services/billing.py'], packages: [] }
  },
  top_god_node: 'app/routes.py',
  must_mention: [
    { id: 'float-rounding', why: 'planted FIXME: float rounding bug', field: 'progress', any: ['(float|round|cent)'] },
    { id: 'proration-wip', why: 'uncommitted proration work', field: 'task_state', any: ['prorat'] }
  ],
  continue_here_file_any: ['app/services/billing.py'],
  must_not_mention: []
};
