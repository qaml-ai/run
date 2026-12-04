terraform {
  required_providers {
    camelrun = {
      source  = "camelai/camelrun"
      version = "~> 0.1"
    }
  }
}

# The API key comes from CAMELRUN_API_KEY when api_key is not set.
provider "camelrun" {
  # api_key  = var.camelrun_api_key
  # base_url = "https://run.camelai.com" # or CAMELRUN_BASE_URL, for a self-hosted camelRun
}
