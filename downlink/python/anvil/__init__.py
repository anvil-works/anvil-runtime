import sys

__author__ = 'Meredydd Luff <meredydd@anvil.works>'

_warnings = {}


class LiveObject():
    def __init__(self, spec):
        self._spec = spec

    def __repr__(self):
        return "<LiveObject: " + self._spec["backend"] + ">"

    def __eq__(self, other):
      return isinstance(other, LiveObject) and other._spec["id"] == self._spec["id"] and other._spec["backend"] == self._spec["backend"]

    def __ne__(self, other):
      return not self.__eq__(other)

    def __hash__(self):
        return hash((self._spec["id"], self._spec["backend"]))


# Hack
def _get_live_object_id(lo):
    if isinstance(lo, LiveObject):
        return lo._spec["id"]
    elif hasattr(lo, "get_id"):
        if _warnings.get("_get_live_object_id") is None:
            _warnings["_get_live_object_id"] = True
            print("Deprecated: _get_live_object_id is no longer required - call row.get_id() instead.")
        return lo.get_id()
    else:
        raise Exception("Not a LiveObject")

def _clear_live_object_caches(lo):
    if isinstance(lo, LiveObject):
        lo._spec["itemCache"] = {}
        lo._spec["iterItems"] = {}
    else:
        raise Exception("Not a LiveObject")

class Media(object):
    @property
    def url(self):
        return self.get_url()
    @property
    def content_type(self):
        return self.get_content_type()
    @property
    def name(self):
        return self.get_name()
    @property
    def length(self):
        return self.get_length()
    
    def get_content_type(self):
        return None

    def get_url(self, download=True):
        return None

    def get_bytes(self):
        raise Exception("get_bytes() not implemented")

    def get_length(self):
        return len(self.get_bytes())

    def get_name(self):
        return None


_byte_string_type = bytes if sys.version_info >= (3,) else basestring
_unicode_string_type = str if sys.version_info >= (3,) else unicode


class BlobMedia(Media):
    def __init__(self, content_type, content, name=None):
        self._content_type = content_type
        if not isinstance(content, _byte_string_type):
            raise TypeError("BlobMedia content must be a byte string.")
        elif isinstance(content, _unicode_string_type):
            content = content.encode("utf-8")
        self._bytes = content
        self._name = name

    def get_content_type(self):
        return self._content_type

    def get_bytes(self):
        return self._bytes

    def get_name(self):
        return self._name

    def __repr__(self):
        return "BlobMedia[%s,%d bytes%s]" % (self._content_type, len(self._bytes), (",name=" + self._name if self._name is not None else ""))

DataMedia = BlobMedia


class URLMedia(Media):
    def __init__(self, url):
        self._url = url
        self._fetched = None

    def _fetch(self):
        import anvil.server
        if self._fetched is None:
            self._fetched = anvil.server.call("anvil.private.http.request", url=self._url)['content']
        return self._fetched

    def get_url(self, download=True):
        return self._url

    def get_bytes(self):
        return self._fetch().get_bytes()

    def get_content_type(self):
        return self._fetch().content_type


def create_lazy_media(mime_type, server_function_name, *args, **kwargs):
    import anvil.server
    return anvil.server.call("anvil.private.mk_LazyMedia", mime_type, server_function_name, *args, **kwargs)


def plot_image():
    import anvil.mpl_util
    return anvil.mpl_util.plot_image()


def is_server_side():
    return True


def _get_service_client_config(path):
    import anvil.server
    # TODO we could cache the return value - but we don't use it anywhere
    return anvil.server.call("anvil.private.get_client_config", path)


class _AppInfo:
    class _Environment:
        def __init__(self, description=None, tags=None, **kwargs):
            self.__dict__.update(name=description, tags=[] if tags is None else tags, **kwargs)

        def __setattr__(self, key, value):
            raise AttributeError("This object is read-only")
        
        def __repr__(self):
            info = ", ".join("{}={!r}".format(key, val) for key, val in self.__dict__.items())
            return "Environment({})".format(info)

    def __init__(self, id, branch):
        self.__dict__.update(
            id=id,
            branch=branch,
            environment=_AppInfo._Environment(),
        )

    def __setattr__(self, key, value):
        raise AttributeError("This object is read-only")
    
    @property
    def package_name(self):
        from anvil import _server
        return _server.get_dep_config("client").get("package_name")

    def _setup(self, environment=None, **kwargs):
        environment = environment or {}
        self.__dict__.update(kwargs)
        self.__dict__['environment'] = _AppInfo._Environment(**environment)
    

    def _config_getter(self, package_name, config_type):
        # TODO cache these calls
        # which is mostly relevant in the uplink case
        # in the downlink case we override the _server.get_dep_config function
        from anvil import _server
        dep_config = _server.get_dep_config(config_type)
        if dep_config is None:
            raise RuntimeError("No dependency config found")


        if package_name is None or package_name == dep_config.get("package_name"):
            return dep_config.get("config", {}).get(config_type, {})

        for dep in dep_config.get("dependency_code", {}).values():
            if dep.get("package_name") == package_name:
                return dep.get("config", {}).get(config_type, {})

        raise ValueError("{} is not part of this app".format(package_name))

    def get_client_config(self, package_name=None):
        return self._config_getter(package_name, "client")

    def get_server_config(self, package_name=None):
        return self._config_getter(package_name, "server")
    
    def get_asset(self, path):
        import anvil.server
        rv = anvil.server.call("anvil.private.get_app_asset", path)
        if rv is None:
            raise ValueError("Asset not found: {}".format(path))
        return rv


app = _AppInfo(None, None)

from ._components import *

from ._client_side_only import _ClientSideOnly

Notification = _ClientSideOnly("Notification")
Slot = _ClientSideOnly("Slot")
HtmlPanel = _ClientSideOnly("HtmlPanel")
WithLayout = _ClientSideOnly("WithLayout")
PluggableUI = _ClientSideOnly("PluggableUI")
pluggable_ui = _ClientSideOnly("pluggable_ui")
GoogleMap.Data = _ClientSideOnly("GoogleMap.Data")

alert = _ClientSideOnly("alert")
set_default_error_handling = _ClientSideOnly("set_default_error_handling")
confirm = _ClientSideOnly("confirm")
get_open_form = _ClientSideOnly("get_open_form")
open_form = _ClientSideOnly("open_form")
get_url_hash = _ClientSideOnly("get_url_hash")
set_url_hash = _ClientSideOnly("set_url_hash")
download = _ClientSideOnly("download")
get_focused_component = _ClientSideOnly("get_focused_component")
set_default_focus = _ClientSideOnly("set_default_focus")
handle = _ClientSideOnly("handle")
property_utils = _ClientSideOnly("property_utils")
