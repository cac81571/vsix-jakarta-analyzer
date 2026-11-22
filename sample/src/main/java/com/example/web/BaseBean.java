package com.example.web;

import java.io.Serializable;

public abstract class BaseBean implements Serializable {
    protected void addMessage(String msg) {
        // FacesContext.getCurrentInstance().addMessage(...)
    }
}
